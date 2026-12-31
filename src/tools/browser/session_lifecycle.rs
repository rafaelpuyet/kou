use std::sync::Arc;

use super::backend::{PageDriver, page_id};
use super::session_pages::{connect_browser, restore_tabs, sweep};
use super::session_persist::persist;
use super::session_protection::clear_protection_for_page;
use super::session_state::{PageEntry, SessionInner};
use super::types::{DEFAULT_TIMEOUT_MS, MAX_PAGES, OPEN_TIMEOUT_MS};

fn is_web_url(value: &str) -> bool {
    let lower = value.trim().to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://")
}

pub async fn ensure_page(
    inner: &Arc<SessionInner>,
    key: &str,
) -> Result<Arc<dyn PageDriver>, String> {
    let _guard = inner.open_lock.lock().await;
    inner.lock().opening += 1;
    let result = ensure_page_inner(inner, key).await;
    inner.lock().opening -= 1;
    result
}

async fn ensure_page_inner(
    inner: &Arc<SessionInner>,
    key: &str,
) -> Result<Arc<dyn PageDriver>, String> {
    let run_key = key;
    let tab_key = inner
        .lock()
        .active
        .get(run_key)
        .cloned()
        .unwrap_or_else(|| run_key.to_owned());
    let existing = {
        let state = inner.lock();
        state.page(&tab_key).map(|entry| entry.page.clone())
    };
    if let Some(page) = existing {
        if !page.is_closed() {
            let now = inner.now_ms();
            {
                let mut state = inner.lock();
                state.seq += 1;
                let seq = state.seq;
                if let Some(entry) = state.page_mut(&tab_key) {
                    entry.used_at = now;
                    entry.seq = seq;
                }
            }
            persist(inner).await;
            return Ok(page);
        }
        clear_protection_for_page(inner, &page);
    }

    let needs_connect = {
        let state = inner.lock();
        match &state.browser {
            Some(browser) => !browser.is_connected(),
            None => true,
        }
    };
    if needs_connect {
        let browser = connect_browser(inner).await?;
        inner.lock().browser = Some(browser.clone());
        restore_tabs(inner, &browser).await;
    }

    let restored_key = inner
        .lock()
        .active
        .get(run_key)
        .cloned()
        .unwrap_or_else(|| run_key.to_owned());
    let restored = {
        let state = inner.lock();
        state
            .page(&restored_key)
            .filter(|entry| !entry.page.is_closed())
            .map(|entry| entry.page.clone())
    };
    if let Some(page) = restored {
        let now = inner.now_ms();
        {
            let mut state = inner.lock();
            state.seq += 1;
            let seq = state.seq;
            if let Some(entry) = state.page_mut(&restored_key) {
                entry.used_at = now;
                entry.seq = seq;
            }
        }
        persist(inner).await;
        return Ok(page);
    }

    let asleep = inner.lock().remove_dormant(&restored_key);
    if let Some(asleep) = asleep
        && is_web_url(&asleep.url)
    {
        let driver = inner
            .lock()
            .browser
            .clone()
            .ok_or_else(|| "browser did not start".to_owned())?;
        let page = driver.new_page().await?;
        page.set_default_timeout(DEFAULT_TIMEOUT_MS);
        let _ = page.goto(&asleep.url, OPEN_TIMEOUT_MS).await;
        let now = inner.now_ms();
        {
            let mut state = inner.lock();
            state.seq += 1;
            let seq = state.seq;
            state.set_page(
                restored_key,
                PageEntry {
                    page: page.clone(),
                    used_at: now,
                    seq,
                },
            );
        }
        persist(inner).await;
        return Ok(page);
    }

    // Idle first: a tab nobody used for hours is not worth keeping, whatever the count.
    sweep(inner).await;
    // Bounded: a new run closes the least recently used tab instead of piling them up.
    loop {
        let victim = {
            let state = inner.lock();
            if state.pages.len() < MAX_PAGES {
                None
            } else {
                state
                    .pages
                    .iter()
                    .min_by_key(|(_, entry)| entry.seq)
                    .map(|(key, _)| key.clone())
            }
        };
        let Some(victim) = victim else {
            break;
        };
        let removed = inner.lock().remove_page(&victim);
        if let Some(stale) = removed {
            clear_protection_for_page(inner, &stale.page);
            stale.page.close().await;
        }
    }
    let driver = inner
        .lock()
        .browser
        .clone()
        .ok_or_else(|| "browser did not start".to_owned())?;
    let page = driver.new_page().await?;
    page.set_default_timeout(DEFAULT_TIMEOUT_MS);
    let now = inner.now_ms();
    {
        let mut state = inner.lock();
        state.seq += 1;
        let seq = state.seq;
        state.set_page(
            tab_key,
            PageEntry {
                page: page.clone(),
                used_at: now,
                seq,
            },
        );
    }
    persist(inner).await;
    Ok(page)
}

/// A new tab in place of one where code of the agent ran: nothing from before can reach it.
pub async fn replace_page(
    inner: &Arc<SessionInner>,
    old: &Arc<dyn PageDriver>,
) -> Result<Arc<dyn PageDriver>, String> {
    let driver = inner
        .lock()
        .browser
        .clone()
        .ok_or_else(|| "browser did not start".to_owned())?;
    let page = driver.new_page().await?;
    page.set_default_timeout(DEFAULT_TIMEOUT_MS);
    let old_id = page_id(old);
    let new_id = page_id(&page);
    {
        let mut state = inner.lock();
        for (_, entry) in &mut state.pages {
            if page_id(&entry.page) == old_id {
                entry.page = page.clone();
            }
        }
        // The new tab goes on from where the old one was, so what it must cover goes with it.
        for filled in state.filled_sites.values_mut() {
            let covered = filled.tabs.get(&old_id) == Some(&true);
            filled.tabs.insert(new_id, covered);
        }
    }
    clear_protection_for_page(inner, old);
    old.close().await;
    Ok(page)
}

/// The live page, for the vault tool (detection + injection).
pub async fn get_page(inner: &Arc<SessionInner>, key: &str) -> Result<Arc<dyn PageDriver>, String> {
    ensure_page(inner, key).await
}

/// The current URL, for domain checks without reading page text.
pub async fn current_url(inner: &Arc<SessionInner>, key: &str) -> Result<String, String> {
    let page = ensure_page(inner, key).await?;
    Ok(page.url().await)
}

/// The open page's URL without starting a browser: empty when this run has none.
pub async fn open_url(inner: &SessionInner, key: &str) -> String {
    let page = {
        let state = inner.lock();
        let tab_key = state
            .active
            .get(key)
            .cloned()
            .unwrap_or_else(|| key.to_owned());
        state
            .page(&tab_key)
            .filter(|entry| !entry.page.is_closed())
            .map(|entry| entry.page.clone())
    };
    match page {
        Some(page) => page.url().await,
        None => String::new(),
    }
}

pub async fn close(inner: &Arc<SessionInner>) {
    // Keep the snapshot on disk: the next start reopens these tabs. A session that
    // never touched the browser leaves the previous snapshot untouched.
    let touched = {
        let state = inner.lock();
        state.browser.is_some() || !state.pages.is_empty()
    };
    if touched {
        persist(inner).await;
    }
    inner.lock().persist_muted = true;
    let (pages, browser) = {
        let state = inner.lock();
        (
            state
                .pages
                .iter()
                .map(|(_, entry)| entry.page.clone())
                .collect::<Vec<_>>(),
            state.browser.clone(),
        )
    };
    // In CDP mode only our tabs close (the browser is managed externally); in launch
    // mode the whole browser closes.
    if inner.opts.cdp_endpoint.is_some() {
        for page in pages {
            page.close().await;
        }
    } else if let Some(browser) = browser {
        browser.close().await;
    }
    {
        let mut state = inner.lock();
        state.browser = None;
        state.pages.clear();
        state.dormant.clear();
        state.active.clear();
        state.refs.clear();
        state.protected_pages.clear();
        state.visited.clear();
        state.started_payments.clear();
        state.scripted_pages.clear();
        state.protected_secrets.clear();
        state.filled_sites.clear();
        state.restored = false;
        state.persist_muted = false;
    }
}
