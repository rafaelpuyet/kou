use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use super::backend::{BoxFuture, BrowserDriver, DriverResult, PageDriver};
use super::launch::{BrowserLaunchOptions, browser_launch_options};
use super::session_protection::ProtectedField;
use super::types::RefTarget;

pub type ConnectFn =
    Arc<dyn Fn() -> BoxFuture<'static, DriverResult<Arc<dyn BrowserDriver>>> + Send + Sync>;
pub type ClockFn = Arc<dyn Fn() -> i64 + Send + Sync>;

#[derive(Clone, Default)]
pub struct SessionDeps {
    /// `connect` is the test seam: the flow is the same with a real browser or a double.
    pub connect: Option<ConnectFn>,
    pub tabs_path: Option<PathBuf>,
    pub now_ms: Option<ClockFn>,
}

pub struct PageEntry {
    pub page: Arc<dyn PageDriver>,
    pub used_at: i64,
    pub seq: u64,
}

pub struct DormantTab {
    pub url: String,
    pub used_at: i64,
    pub seq: u64,
}

pub struct FilledSite {
    pub secrets: Vec<String>,
    /// Tabs that were on the site; false once the agent sent the tab somewhere else.
    pub tabs: HashMap<usize, bool>,
}

pub struct ProtectedPage {
    pub page: Arc<dyn PageDriver>,
    pub fields: Vec<ProtectedField>,
}

#[derive(Default)]
pub struct SessionState {
    pub browser: Option<Arc<dyn BrowserDriver>>,
    /// One page per run: every run shares the profile (cookies, login) and owns its tab.
    /// Insertion order is kept because tab listing and restoring follow it.
    pub pages: Vec<(String, PageEntry)>,
    /// Idle tabs closed to free memory; their URL reopens on next use.
    pub dormant: Vec<(String, DormantTab)>,
    /// Each run has an active tab; its key is in `pages` or `dormant`.
    pub active: HashMap<String, String>,
    /// Refs from the last `find`, per run. A ref is never reused across finds.
    pub refs: HashMap<String, HashMap<String, RefTarget>>,
    /// Pages whose current document the vault filled, with the fields it used.
    pub protected_pages: HashMap<usize, ProtectedPage>,
    /// Sites each tab went through on its own since the agent last opened an address in it.
    pub visited: HashMap<usize, Vec<String>>,
    /// Card fills typed in part, waiting for the next step of the same payment.
    pub started_payments: HashMap<String, crate::vault::StartedPayment>,
    /// Tabs where code of the agent ran. It, or a window it opened, can reach every later document there.
    pub scripted_pages: HashMap<usize, Arc<dyn PageDriver>>,
    /// Values that must never cross, on any page.
    pub protected_secrets: Vec<String>,
    /// Every value filled on each site: protected there and in the tabs that came from it.
    pub filled_sites: HashMap<String, FilledSite>,
    pub tab_seq: u64,
    pub seq: u64,
    pub has_opened: bool,
    /// Tabs restored from the previous run; cleared on close so a reuse restores again.
    pub restored: bool,
    /// While closing or restoring, tab events must not overwrite the saved snapshot.
    pub persist_muted: bool,
    /// In-flight page opens; an idle browser is not shut down underneath one.
    pub opening: usize,
    pub live_handoff: HashSet<String>,
}

impl SessionState {
    pub fn page(&self, key: &str) -> Option<&PageEntry> {
        self.pages
            .iter()
            .find(|(name, _)| name == key)
            .map(|(_, entry)| entry)
    }

    pub fn page_mut(&mut self, key: &str) -> Option<&mut PageEntry> {
        self.pages
            .iter_mut()
            .find(|(name, _)| name == key)
            .map(|(_, entry)| entry)
    }

    pub fn remove_page(&mut self, key: &str) -> Option<PageEntry> {
        let index = self.pages.iter().position(|(name, _)| name == key)?;
        Some(self.pages.remove(index).1)
    }

    pub fn set_page(&mut self, key: String, entry: PageEntry) {
        if let Some(existing) = self.page_mut(&key) {
            *existing = entry;
        } else {
            self.pages.push((key, entry));
        }
    }

    pub fn dormant(&self, key: &str) -> Option<&DormantTab> {
        self.dormant
            .iter()
            .find(|(name, _)| name == key)
            .map(|(_, entry)| entry)
    }

    pub fn remove_dormant(&mut self, key: &str) -> Option<DormantTab> {
        let index = self.dormant.iter().position(|(name, _)| name == key)?;
        Some(self.dormant.remove(index).1)
    }

    pub fn set_dormant(&mut self, key: String, entry: DormantTab) {
        if let Some(existing) = self
            .dormant
            .iter_mut()
            .find(|(name, _)| *name == key)
            .map(|(_, entry)| entry)
        {
            *existing = entry;
        } else {
            self.dormant.push((key, entry));
        }
    }
}

pub struct SessionInner {
    pub opts: BrowserLaunchOptions,
    pub deps: SessionDeps,
    pub state: Mutex<SessionState>,
    pub open_lock: tokio::sync::Mutex<()>,
}

impl SessionInner {
    pub fn create(opts: Option<BrowserLaunchOptions>, deps: SessionDeps) -> Arc<Self> {
        let mut resolved = opts.unwrap_or_else(browser_launch_options);
        if let Ok(profile) = std::env::var("KOU_BROWSER_PROFILE_DIR") {
            let trimmed = profile.trim();
            if !trimmed.is_empty() {
                resolved.profile_dir = PathBuf::from(trimmed);
            }
        }
        Arc::new(SessionInner {
            opts: resolved,
            deps,
            state: Mutex::new(SessionState::default()),
            open_lock: tokio::sync::Mutex::new(()),
        })
    }

    pub fn lock(&self) -> MutexGuard<'_, SessionState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn now_ms(&self) -> i64 {
        if let Some(clock) = &self.deps.now_ms {
            return clock();
        }
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|elapsed| elapsed.as_millis() as i64)
            .unwrap_or(0)
    }
}

/// Appends the site the tab is on now to what it went through on its own.
pub async fn record_visited(inner: &SessionInner, page: &Arc<dyn PageDriver>) {
    let site = crate::vault::extract_base_domain(&page.url().await);
    let mut state = inner.lock();
    let sites = state
        .visited
        .entry(super::backend::page_id(page))
        .or_default();
    if !sites.contains(&site) {
        sites.push(site);
    }
}

pub fn push_unique(list: &mut Vec<String>, value: String) {
    if !value.is_empty() && !list.contains(&value) {
        list.push(value);
    }
}
