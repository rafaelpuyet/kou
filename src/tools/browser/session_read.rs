use std::sync::Arc;

use serde::Serialize;
use serde_json::Value;

use super::backend::page_id;
use super::redaction::MASKED;
use super::search::{SearchMode, SearchOptions, SearchOutcome};
use super::search_page::search_in_page;
use super::session_lifecycle::ensure_page;
use super::session_protection::{
    clean, holds_values, leaks, mark_scripted, meta, release_page, screenshot_masks,
    track_filled_tab,
};
use super::session_state::SessionInner;
use super::types::DEFAULT_TIMEOUT_MS;

const READ_JS: &str = "(() => { const el = document.querySelector(\"main, article, [role=main]\") || document.body; return el ? (el.innerText || \"\") : \"\"; })()";

/// Head+tail truncation: the end is where errors and summaries live.
pub fn truncate(text: &str, max_chars: usize) -> String {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= max_chars {
        return text.to_owned();
    }
    let head = max_chars * 2 / 5;
    let tail = max_chars.saturating_sub(head);
    let removed = chars.len() - max_chars;
    let head_text: String = chars[..head].iter().collect();
    let tail_text: String = chars[chars.len() - tail..].iter().collect();
    format!("{head_text}\n\n[...truncated {removed} chars...]\n\n{tail_text}")
}

#[derive(Debug, Clone, Serialize)]
pub struct ReadResult {
    pub url: String,
    pub title: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct EvalResult {
    pub url: String,
    pub title: String,
    pub result: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub struct ScreenshotBytes {
    pub buffer: Vec<u8>,
    pub bytes: usize,
}

/// Visible text: `textContent` reads scripts, styles and hidden nodes as content.
pub async fn read(
    inner: &Arc<SessionInner>,
    max_chars: usize,
    key: &str,
) -> Result<ReadResult, String> {
    let page = ensure_page(inner, key).await?;
    track_filled_tab(inner, &page).await;
    page.wait_for_load_state("networkidle", 3_000).await;
    let text = match page.evaluate(0, READ_JS).await {
        Ok(Value::String(text)) => text.trim().to_owned(),
        _ => String::new(),
    };
    let shown = clean(inner, Some(&page), &text).await;
    let (url, title) = meta(inner, &page).await;
    if shown == MASKED {
        return Ok(ReadResult {
            url,
            title,
            text: String::new(),
            blocked: Some("protected".to_owned()),
            error: Some(
                "the page text contains a protected credential; the value was not returned"
                    .to_owned(),
            ),
        });
    }
    Ok(ReadResult {
        url,
        title,
        text: truncate(&shown, max_chars),
        blocked: (text.is_empty()).then(|| "empty".to_owned()),
        error: None,
    })
}

/// The engines are pages: the session navigates them and parses what they render.
pub async fn search(
    inner: &Arc<SessionInner>,
    query: &str,
    options: &SearchOptions,
    key: &str,
) -> Result<SearchOutcome, String> {
    let page = ensure_page(inner, key).await?;
    let from = page.url().await;
    let mode = if inner.opts.cdp_endpoint.is_some() {
        SearchMode::Cdp
    } else {
        SearchMode::Headless
    };
    let order = match &options.order {
        Some(order) => order.clone(),
        None => std::env::var("KOU_SEARCH_ORDER")
            .map(|value| value.trim().to_owned())
            .unwrap_or_default(),
    };
    let resolved = SearchOptions {
        count: options.count,
        engine: options.engine,
        order: Some(order),
        market: options.market.clone(),
        mode: Some(mode),
        timeout_ms: options.timeout_ms,
    };
    let outcome = search_in_page(&page, query, &resolved).await?;
    release_page(inner, &page, &from).await;
    Ok(outcome)
}

pub async fn screenshot(
    inner: &Arc<SessionInner>,
    full_page: bool,
    key: &str,
) -> Result<ScreenshotBytes, String> {
    let page = ensure_page(inner, key).await?;
    track_filled_tab(inner, &page).await;
    let mut request = screenshot_masks(inner, &page).await?;
    request.full_page = full_page;
    let buffer = page.screenshot(&request).await?;
    let bytes = buffer.len();
    Ok(ScreenshotBytes { buffer, bytes })
}

/// Page JS escape hatch. The result never crosses if it carries a protected value.
pub async fn evaluate(
    inner: &Arc<SessionInner>,
    js: &str,
    key: &str,
) -> Result<EvalResult, String> {
    let page = ensure_page(inner, key).await?;
    page.wait_for_load_state("domcontentloaded", DEFAULT_TIMEOUT_MS)
        .await;
    if holds_values(inner, &page).await
        || inner.lock().protected_pages.contains_key(&page_id(&page))
    {
        return Err(
            "eval is disabled while the page holds protected credentials; it returns once the page changes"
                .to_owned(),
        );
    }
    mark_scripted(inner, &page);
    let value = page.evaluate_js(js).await?;
    let text = match value {
        Value::String(text) => text,
        other => serde_json::to_string(&other).unwrap_or_else(|_| "null".to_owned()),
    };
    let leaked = leaks(inner, &page, &text).await;
    let (url, title) = meta(inner, &page).await;
    if leaked {
        return Ok(EvalResult {
            url,
            title,
            result: String::new(),
            blocked: Some("protected".to_owned()),
            error: Some(
                "the code returned a protected credential; the value was not returned".to_owned(),
            ),
        });
    }
    Ok(EvalResult {
        url,
        title,
        result: truncate(&text, 8_000),
        blocked: None,
        error: None,
    })
}
