use std::sync::Arc;

use serde::Serialize;

use super::backend::PageDriver;
use super::session_lifecycle::{ensure_page, replace_page};
use super::session_pages::close_browser_if_idle;
use super::session_persist::persist;
use super::session_protection::{
    clean, clear_protection_for_page, meta, release_page, track_filled_tab,
};
use super::session_state::SessionInner;
use super::types::{FIRST_OPEN_TIMEOUT_MS, OPEN_TIMEOUT_MS};

const BLOCKED_SCHEMES: [&str; 5] = ["file:", "javascript:", "data:", "chrome:", "about:"];

#[derive(Debug, Clone, Serialize)]
pub struct TabMeta {
    pub id: String,
    pub url: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ListedTab {
    pub id: String,
    pub url: String,
    pub title: String,
    pub active: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct NavigateResult {
    pub url: String,
    pub title: String,
    pub status: Option<u16>,
}

#[derive(Debug, Clone, Serialize)]
pub struct OpenResult {
    pub url: String,
    pub title: String,
    pub status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tab: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CloseOutcome {
    pub closed: bool,
    pub active: String,
}

fn owned_by(id: &str, run_key: &str) -> bool {
    id == run_key || id.starts_with(&format!("{run_key}::"))
}

fn is_web_url(value: &str) -> bool {
    let lower = value.trim().to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://")
}

async fn page_meta(inner: &SessionInner, page: &Arc<dyn PageDriver>) -> (String, String) {
    meta(inner, page).await
}

/// Opens a tab, makes it active, and optionally navigates it.
pub async fn create_tab(
    inner: &Arc<SessionInner>,
    run_key: &str,
    url: Option<&str>,
) -> Result<TabMeta, String> {
    let id = {
        let mut state = inner.lock();
        state.tab_seq += 1;
        format!("{run_key}::{}", state.tab_seq)
    };
    let page = ensure_page(inner, &id).await?;
    {
        let mut state = inner.lock();
        state.active.insert(run_key.to_owned(), id.clone());
        state.refs.remove(run_key);
    }
    persist(inner).await;
    if let Some(url) = url {
        navigate(inner, url, &id).await?;
    }
    let (url, title) = page_meta(inner, &page).await;
    Ok(TabMeta { id, url, title })
}

/// Every tab this run owns, with the active one marked.
pub async fn list_tabs(inner: &Arc<SessionInner>, run_key: &str) -> Vec<ListedTab> {
    let (active_id, entries) = {
        let state = inner.lock();
        let active = state
            .active
            .get(run_key)
            .cloned()
            .unwrap_or_else(|| run_key.to_owned());
        let entries = state
            .pages
            .iter()
            .filter(|(id, _)| owned_by(id, run_key))
            .map(|(id, entry)| (id.clone(), entry.page.clone()))
            .collect::<Vec<_>>();
        (active, entries)
    };
    let mut tabs = Vec::with_capacity(entries.len());
    for (id, page) in entries {
        let url = page.url().await;
        let url = clean(inner, Some(&page), &url).await;
        let title = page.title().await;
        let title = clean(inner, Some(&page), &title).await;
        tabs.push(ListedTab {
            id: id.clone(),
            url,
            title,
            active: id == active_id,
        });
    }
    tabs
}

pub async fn switch_tab(
    inner: &Arc<SessionInner>,
    run_key: &str,
    id: &str,
) -> Result<TabMeta, String> {
    let page = {
        let state = inner.lock();
        if !owned_by(id, run_key) {
            None
        } else {
            state.page(id).map(|entry| entry.page.clone())
        }
    };
    let Some(page) = page else {
        return Err(format!("unknown tab: {id}"));
    };
    {
        let mut state = inner.lock();
        state.active.insert(run_key.to_owned(), id.to_owned());
        state.refs.remove(run_key);
    }
    persist(inner).await;
    let (url, title) = page_meta(inner, &page).await;
    Ok(TabMeta {
        id: id.to_owned(),
        url,
        title,
    })
}

pub async fn close_tab(
    inner: &Arc<SessionInner>,
    run_key: &str,
    id: &str,
) -> Result<CloseOutcome, String> {
    let entry = {
        let mut state = inner.lock();
        if !owned_by(id, run_key) {
            None
        } else {
            state.remove_page(id)
        }
    };
    let Some(entry) = entry else {
        let active = inner
            .lock()
            .active
            .get(run_key)
            .cloned()
            .unwrap_or_else(|| run_key.to_owned());
        return Ok(CloseOutcome {
            closed: false,
            active,
        });
    };
    clear_protection_for_page(inner, &entry.page);
    entry.page.close().await;
    let active_id = {
        let mut state = inner.lock();
        let current = state
            .active
            .get(run_key)
            .cloned()
            .unwrap_or_else(|| run_key.to_owned());
        if current == id {
            state.refs.remove(run_key);
            let next = state
                .pages
                .iter()
                .find(|(key, _)| owned_by(key, run_key))
                .map(|(key, _)| key.clone())
                .unwrap_or_else(|| run_key.to_owned());
            state.active.insert(run_key.to_owned(), next.clone());
            next
        } else {
            current
        }
    };
    persist(inner).await;
    close_browser_if_idle(inner).await;
    Ok(CloseOutcome {
        closed: true,
        active: active_id,
    })
}

pub async fn navigate(
    inner: &Arc<SessionInner>,
    url: &str,
    key: &str,
) -> Result<NavigateResult, String> {
    let lower = url.trim().to_lowercase();
    let scheme = url.split(':').next().unwrap_or("");
    if BLOCKED_SCHEMES
        .iter()
        .any(|blocked| lower.starts_with(blocked))
        || !is_web_url(url)
    {
        return Err(format!("blocked URL scheme: {scheme}"));
    }
    let mut page = ensure_page(inner, key).await?;
    {
        let mut state = inner.lock();
        state.refs.remove(key);
    }
    let timeout = {
        let state = inner.lock();
        if state.has_opened {
            OPEN_TIMEOUT_MS
        } else {
            FIRST_OPEN_TIMEOUT_MS
        }
    };
    let from = page.url().await;
    let scripted = {
        let state = inner.lock();
        state
            .scripted_pages
            .contains_key(&super::backend::page_id(&page))
    };
    if scripted {
        page = replace_page(inner, &page).await?;
    }
    let response = page.goto(url, timeout).await?;
    inner.lock().has_opened = true;
    if !response.same_document {
        // A real navigation is a new document: the old filled document is gone.
        inner
            .lock()
            .protected_pages
            .remove(&super::backend::page_id(&page));
    }
    track_filled_tab(inner, &page).await;
    release_page(inner, &page, &from).await;
    persist(inner).await;
    let (url, title) = page_meta(inner, &page).await;
    Ok(NavigateResult {
        url,
        title,
        status: response.status,
    })
}

/// Opens a URL in this run's tab, or in a new one.
pub async fn open(
    inner: &Arc<SessionInner>,
    url: &str,
    new_tab: bool,
    key: &str,
) -> Result<OpenResult, String> {
    if new_tab {
        let tab = create_tab(inner, key, Some(url)).await?;
        return Ok(OpenResult {
            url: tab.url,
            title: tab.title,
            status: None,
            tab: Some(tab.id),
        });
    }
    let result = navigate(inner, url, key).await?;
    Ok(OpenResult {
        url: result.url,
        title: result.title,
        status: result.status,
        tab: None,
    })
}
