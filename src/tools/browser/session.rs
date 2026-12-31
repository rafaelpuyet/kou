use std::sync::Arc;

use super::backend::{PageDriver, ScreenshotRequest};
use super::launch::BrowserLaunchOptions;
use super::search::{SearchOptions, SearchOutcome};
use super::session_act::{ActOutcome, act};
use super::session_find::find;
use super::session_lifecycle;
use super::session_pages;
use super::session_protection::{self, FilledValue, ProtectedField};
use super::session_read::{self, EvalResult, ReadResult, ScreenshotBytes};
use super::session_state::{ConnectFn, SessionDeps, SessionInner};
use super::session_tabs::{self, CloseOutcome, ListedTab, NavigateResult, OpenResult, TabMeta};
use super::types::{ActStep, FindResult, MAX_EXTRACT_CHARS};

#[derive(Clone)]
pub struct BrowserSession {
    pub(crate) inner: Arc<SessionInner>,
}

impl Default for BrowserSession {
    fn default() -> Self {
        Self::new()
    }
}

impl BrowserSession {
    pub fn new() -> Self {
        Self::with_options(BrowserLaunchOptions::default(), SessionDeps::default())
    }

    /// `connect` is the test seam: the flow is the same with a real browser or a double.
    pub fn with_connect(connect: ConnectFn) -> Self {
        Self::with_options(
            BrowserLaunchOptions::default(),
            SessionDeps {
                connect: Some(connect),
                ..SessionDeps::default()
            },
        )
    }

    pub fn with_options(opts: BrowserLaunchOptions, deps: SessionDeps) -> Self {
        BrowserSession {
            inner: SessionInner::create(Some(opts), deps),
        }
    }

    pub async fn sweep(&self) -> usize {
        session_pages::sweep(&self.inner).await
    }

    /// The live page, for the vault tool (detection + injection).
    pub async fn get_page(&self, key: &str) -> Result<Arc<dyn PageDriver>, String> {
        session_lifecycle::get_page(&self.inner, key).await
    }

    /// The current URL, for domain checks without reading page text.
    pub async fn current_url(&self, key: &str) -> Result<String, String> {
        session_lifecycle::current_url(&self.inner, key).await
    }

    /// The open page's URL without starting a browser: empty when this run has none.
    pub async fn open_url(&self, key: &str) -> String {
        session_lifecycle::open_url(&self.inner, key).await
    }

    /// Sites this run's page went through on its own, the open one included.
    pub fn visited(&self, key: &str) -> Vec<String> {
        let state = self.inner.lock();
        let tab_key = state
            .active
            .get(key)
            .cloned()
            .unwrap_or_else(|| key.to_owned());
        match state.page(&tab_key) {
            Some(entry) => state
                .visited
                .get(&super::backend::page_id(&entry.page))
                .cloned()
                .unwrap_or_default(),
            None => Vec::new(),
        }
    }

    pub fn started_payment(&self, key: &str) -> Option<crate::vault::StartedPayment> {
        self.inner.lock().started_payments.get(key).cloned()
    }

    pub fn set_started_payment(&self, key: &str, value: Option<crate::vault::StartedPayment>) {
        let mut state = self.inner.lock();
        match value {
            Some(value) => {
                state.started_payments.insert(key.to_owned(), value);
            }
            None => {
                state.started_payments.remove(key);
            }
        }
    }

    pub fn clear_started_payment(&self, payment: &str) {
        self.inner
            .lock()
            .started_payments
            .retain(|_, step| step.payment != payment);
    }

    /// Masks the filled values in a text about this run's page, such as an error.
    pub async fn clean(&self, text: &str, key: &str) -> String {
        let page = {
            let state = self.inner.lock();
            let tab_key = state
                .active
                .get(key)
                .cloned()
                .unwrap_or_else(|| key.to_owned());
            state.page(&tab_key).map(|entry| entry.page.clone())
        };
        session_protection::clean(&self.inner, page.as_ref(), text).await
    }

    /// Called by the vault right before it types: from here on these values never cross the tool.
    pub fn register_protection(
        &self,
        fields: &[ProtectedField],
        values: &[FilledValue],
        page: &Arc<dyn PageDriver>,
        site: &str,
    ) {
        session_protection::register_protection(&self.inner, fields, values, page, site);
    }

    /// True when the agent ran code in this tab or in another open one that can reach into it.
    pub async fn ran_code(&self, page: &Arc<dyn PageDriver>, sites: &[String]) -> bool {
        session_protection::ran_code(&self.inner, page, sites).await
    }

    /// True while a filled document is still open: code and vision questions are closed, not filtered.
    pub fn has_protection(&self) -> bool {
        session_protection::has_protection(&self.inner)
    }

    /// Opens a tab, makes it active, and optionally navigates it.
    pub async fn new_tab(&self, run_key: &str, url: Option<&str>) -> Result<TabMeta, String> {
        session_tabs::create_tab(&self.inner, run_key, url).await
    }

    /// Every tab this run owns, with the active one marked.
    pub async fn list_tabs(&self, run_key: &str) -> Vec<ListedTab> {
        session_tabs::list_tabs(&self.inner, run_key).await
    }

    pub async fn switch_tab(&self, run_key: &str, id: &str) -> Result<TabMeta, String> {
        session_tabs::switch_tab(&self.inner, run_key, id).await
    }

    pub async fn close_tab(&self, run_key: &str, id: &str) -> Result<CloseOutcome, String> {
        session_tabs::close_tab(&self.inner, run_key, id).await
    }

    pub async fn navigate(&self, url: &str, key: &str) -> Result<NavigateResult, String> {
        session_tabs::navigate(&self.inner, url, key).await
    }

    /// Opens a URL in this run's tab, or in a new one.
    pub async fn open(&self, url: &str, new_tab: bool, key: &str) -> Result<OpenResult, String> {
        session_tabs::open(&self.inner, url, new_tab, key).await
    }

    /// The last `find` becomes the set `act` can resolve.
    pub async fn find(&self, what: &str, limit: usize, key: &str) -> Result<FindResult, String> {
        find(&self.inner, what, limit, key).await
    }

    /// Runs one or more interactions in order; each step reports what changed.
    pub async fn act(
        &self,
        steps: &[ActStep],
        key: &str,
        on_error: &str,
    ) -> Result<ActOutcome, String> {
        act(&self.inner, steps, key, on_error).await
    }

    /// Visible text: `textContent` reads scripts, styles and hidden nodes as content.
    pub async fn read(&self, max_chars: usize, key: &str) -> Result<ReadResult, String> {
        session_read::read(&self.inner, max_chars, key).await
    }

    /// The engines are pages: the session navigates them and parses what they render.
    pub async fn search(
        &self,
        query: &str,
        options: &SearchOptions,
        key: &str,
    ) -> Result<SearchOutcome, String> {
        session_read::search(&self.inner, query, options, key).await
    }

    pub async fn screenshot(&self, full_page: bool, key: &str) -> Result<ScreenshotBytes, String> {
        session_read::screenshot(&self.inner, full_page, key).await
    }

    /// Page JS escape hatch. The result never crosses if it carries a protected value.
    pub async fn evaluate(&self, js: &str, key: &str) -> Result<EvalResult, String> {
        session_read::evaluate(&self.inner, js, key).await
    }

    pub async fn close(&self) {
        session_lifecycle::close(&self.inner).await;
    }

    pub fn default_extract_chars() -> usize {
        MAX_EXTRACT_CHARS
    }

    pub fn screenshot_placeholder() -> ScreenshotRequest {
        ScreenshotRequest::default()
    }
}
