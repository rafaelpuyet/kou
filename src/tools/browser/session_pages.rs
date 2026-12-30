use std::sync::Arc;

use regex::Regex;

use super::backend::{BrowserDriver, DriverResult};
use super::session_persist::{load_saved_tabs, persist};
use super::session_protection::{clean, clear_protection_for_page};
use super::session_state::{DormantTab, PageEntry, SessionInner};
use super::types::{DEFAULT_TIMEOUT_MS, DORMANT_PAGE_MS, IDLE_PAGE_MS, MAX_PAGES, OPEN_TIMEOUT_MS};

fn is_web_url(value: &str) -> bool {
    let lower = value.trim().to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://")
}

pub async fn connect_browser(inner: &SessionInner) -> DriverResult<Arc<dyn BrowserDriver>> {
    if let Some(connect) = inner.deps.connect.clone() {
        return connect().await;
    }
    if let Some(endpoint) = &inner.opts.cdp_endpoint {
        return super::chromium::connect_cdp(endpoint).await;
    }
    super::chromium::launch_managed(&inner.opts).await
}

/// Reopen the previous run's tabs once per session, right after connecting.
pub async fn restore_tabs(inner: &SessionInner, driver: &Arc<dyn BrowserDriver>) {
    if inner.deps.tabs_path.is_none() || inner.opts.cdp_endpoint.is_some() {
        return;
    }
    {
        let state = inner.lock();
        if state.pages.iter().any(|(_, entry)| !entry.page.is_closed()) {
            return;
        }
        if state.restored {
            return;
        }
    }
    inner.lock().restored = true;
    let Some(path) = inner.deps.tabs_path.clone() else {
        return;
    };
    let Some(saved) = load_saved_tabs(&path) else {
        return;
    };
    let now = inner.now_ms();
    let mut tabs: Vec<_> = saved
        .tabs
        .iter()
        .filter(|tab| tab.dormant != Some(true) && now - tab.used_at <= IDLE_PAGE_MS)
        .cloned()
        .collect();
    if tabs.len() > MAX_PAGES {
        let mut sorted = tabs.clone();
        sorted.sort_by(|a, b| b.seq.cmp(&a.seq));
        let keep: std::collections::HashSet<String> = sorted
            .into_iter()
            .take(MAX_PAGES)
            .map(|tab| tab.key)
            .collect();
        tabs.retain(|tab| keep.contains(&tab.key));
    }
    let mut dormant: Vec<_> = saved
        .tabs
        .iter()
        .filter(|tab| {
            now - tab.used_at <= DORMANT_PAGE_MS
                && (tab.dormant == Some(true) || now - tab.used_at > IDLE_PAGE_MS)
        })
        .cloned()
        .collect();
    if dormant.len() > MAX_PAGES {
        let mut sorted = dormant.clone();
        sorted.sort_by(|a, b| b.seq.cmp(&a.seq));
        let keep: std::collections::HashSet<String> = sorted
            .into_iter()
            .take(MAX_PAGES)
            .map(|tab| tab.key)
            .collect();
        dormant.retain(|tab| keep.contains(&tab.key));
    }
    inner.lock().persist_muted = true;
    let result = restore_pages(inner, driver, &saved, &tabs, &dormant).await;
    inner.lock().persist_muted = false;
    if result {
        persist(inner).await;
    }
}

async fn restore_pages(
    inner: &SessionInner,
    driver: &Arc<dyn BrowserDriver>,
    saved: &super::session_persist::SavedTabs,
    tabs: &[super::session_persist::SavedTab],
    dormant: &[super::session_persist::SavedTab],
) -> bool {
    {
        let mut state = inner.lock();
        state.dormant.clear();
        for tab in dormant {
            state.set_dormant(
                tab.key.clone(),
                DormantTab {
                    url: tab.url.clone(),
                    used_at: tab.used_at,
                    seq: tab.seq,
                },
            );
        }
    }
    // Chromium may bring pages of its own; the tabs come from the snapshot only.
    for page in driver.pages().await {
        page.close().await;
    }
    let suffix_re = Regex::new(r"::(\d+)$").expect("tab suffix regex");
    for tab in tabs {
        let page = match driver.new_page().await {
            Ok(page) => page,
            Err(_) => continue,
        };
        page.set_default_timeout(DEFAULT_TIMEOUT_MS);
        {
            let mut state = inner.lock();
            state.set_page(
                tab.key.clone(),
                PageEntry {
                    page: page.clone(),
                    used_at: tab.used_at,
                    seq: tab.seq,
                },
            );
            state.seq = state.seq.max(tab.seq);
            if let Some(captures) = suffix_re.captures(&tab.key)
                && let Some(number) = captures.get(1).and_then(|m| m.as_str().parse::<u64>().ok())
            {
                state.tab_seq = state.tab_seq.max(number);
            }
        }
        if is_web_url(&tab.url) {
            let _ = page.goto(&tab.url, OPEN_TIMEOUT_MS).await;
        }
    }
    {
        let mut state = inner.lock();
        for (run_key, tab_key) in &saved.active {
            let exists = state.page(tab_key).is_some() || state.dormant(tab_key).is_some();
            if exists {
                state.active.insert(run_key.clone(), tab_key.clone());
            }
        }
        state.seq = state.seq.max(saved.seq);
        state.tab_seq = state.tab_seq.max(saved.tab_seq);
    }
    true
}

fn prune_dormant(inner: &SessionInner, now: i64) {
    let mut state = inner.lock();
    state
        .dormant
        .retain(|(_, entry)| now - entry.used_at <= DORMANT_PAGE_MS);
    if state.dormant.len() <= MAX_PAGES {
        return;
    }
    let mut sorted: Vec<(String, u64)> = state
        .dormant
        .iter()
        .map(|(key, entry)| (key.clone(), entry.seq))
        .collect();
    sorted.sort_by(|a, b| b.1.cmp(&a.1));
    let keep: std::collections::HashSet<String> = sorted
        .into_iter()
        .take(MAX_PAGES)
        .map(|(key, _)| key)
        .collect();
    state.dormant.retain(|(key, _)| keep.contains(key));
}

/// Closes the managed browser when it has no live pages left; it relaunches on next use.
pub async fn close_browser_if_idle(inner: &SessionInner) {
    let browser = {
        let mut state = inner.lock();
        if state.persist_muted
            || state.opening > 0
            || !state.pages.is_empty()
            || state.browser.is_none()
            || inner.opts.cdp_endpoint.is_some()
        {
            return;
        }
        state.restored = false;
        state.browser.take()
    };
    let Some(browser) = browser else {
        return;
    };
    inner.lock().persist_muted = true;
    browser.close().await;
    inner.lock().persist_muted = false;
}

/// Closes every tab untouched for `IDLE_PAGE_MS`, keeping its URL dormant; returns how many went.
pub async fn sweep(inner: &SessionInner) -> usize {
    let now = inner.now_ms();
    let mut closed = 0;
    loop {
        let candidate = {
            let state = inner.lock();
            state
                .pages
                .iter()
                .find(|(_, entry)| now - entry.used_at > IDLE_PAGE_MS)
                .map(|(key, entry)| (key.clone(), entry.used_at, entry.seq))
        };
        let Some((key, used_at, seq)) = candidate else {
            break;
        };
        let Some(entry) = inner.lock().remove_page(&key) else {
            break;
        };
        let url = entry.page.url().await;
        clear_protection_for_page(inner, &entry.page);
        if is_web_url(&url) {
            let cleaned = clean(inner, Some(&entry.page), &url).await;
            inner.lock().set_dormant(
                key,
                DormantTab {
                    url: cleaned,
                    used_at,
                    seq,
                },
            );
        }
        entry.page.close().await;
        closed += 1;
    }
    prune_dormant(inner, now);
    if closed > 0 {
        persist(inner).await;
    }
    close_browser_if_idle(inner).await;
    closed
}
