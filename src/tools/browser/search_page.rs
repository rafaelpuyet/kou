//! Search inside pages: waits for results and parses what the engine rendered.
use std::collections::HashSet;
use std::time::{Duration, Instant};

use serde_json::Value;

use super::backend::{DriverResult, PageDriver};
use super::market::search_market;
use super::search::{
    EngineConfig, SearchAttempt, SearchBlock, SearchMode, SearchOptions, SearchOutcome,
    SearchResult, blocked_from, decode_result_href, engine_config, engine_order, search_url,
};
struct RawResult {
    title: String,
    href: String,
    snippet: String,
    cite: String,
    ad: bool,
}

struct Waited {
    blocked: Option<SearchBlock>,
}

async fn wait_for_results(
    page: &std::sync::Arc<dyn PageDriver>,
    config: &EngineConfig,
    timeout_ms: u64,
) -> Waited {
    let started = Instant::now();
    while started.elapsed() < Duration::from_millis(timeout_ms) {
        let has_captcha = matches!(
            page.evaluate(
                0,
                "!!document.querySelector(\"#captcha-form, iframe[src*='recaptcha']\")"
            )
            .await,
            Ok(Value::Bool(true))
        );
        let text = match page
            .evaluate(0, "document.body ? document.body.innerText : \"\"")
            .await
        {
            Ok(Value::String(text)) => text,
            _ => String::new(),
        };
        let url = page.url().await;
        if let Some(blocked) = blocked_from(&url, &text, has_captcha) {
            return Waited {
                blocked: Some(blocked),
            };
        }
        let selector = serde_json::to_string(config.item).unwrap_or_else(|_| "\"\"".to_owned());
        let count = match page
            .evaluate(0, &format!("document.querySelectorAll({selector}).length"))
            .await
        {
            Ok(Value::Number(number)) => number.as_u64().unwrap_or(0) as usize,
            _ => 0,
        };
        if count > 0 {
            return Waited { blocked: None };
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    Waited { blocked: None }
}

async fn read_results(
    page: &std::sync::Arc<dyn PageDriver>,
    config: &EngineConfig,
) -> Vec<RawResult> {
    let cfg = serde_json::json!({
        "item": config.item,
        "anchor": config.anchor,
        "title": config.title,
        "snippet": config.snippet,
        "cite": config.cite,
        "ad": config.ad,
    });
    let expression = format!(
        "(() => {{ const cfg = {cfg}; return Array.from(document.querySelectorAll(cfg.item)).map((node) => {{ \
         const anchor = cfg.anchor === \"\" ? node : node.querySelector(cfg.anchor); \
         const titleNode = cfg.title === \"\" ? anchor : node.querySelector(cfg.title); \
         const snippetNode = cfg.snippet === \"\" ? null : node.querySelector(cfg.snippet); \
         const citeNode = cfg.cite === \"\" ? null : node.querySelector(cfg.cite); \
         return {{ title: ((titleNode && titleNode.textContent) || \"\").trim(), \
         href: anchor instanceof HTMLAnchorElement ? anchor.href : \"\", \
         snippet: ((snippetNode && snippetNode.textContent) || \"\").trim(), \
         cite: ((citeNode && citeNode.textContent) || \"\").trim(), \
         ad: cfg.ad !== \"\" && (node.matches(cfg.ad) || node.closest(cfg.ad) !== null) }}; }}); }})()"
    );
    let Ok(Value::Array(items)) = page.evaluate(0, &expression).await else {
        return Vec::new();
    };
    items
        .into_iter()
        .filter_map(|item| {
            let object = item.as_object()?;
            let text = |key: &str| {
                object
                    .get(key)
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned()
            };
            Some(RawResult {
                title: text("title"),
                href: text("href"),
                snippet: text("snippet"),
                cite: text("cite"),
                ad: object.get("ad").and_then(Value::as_bool).unwrap_or(false),
            })
        })
        .collect()
}

/// Navigates the given page through the engines until one answers with results.
pub async fn search_in_page(
    page: &std::sync::Arc<dyn PageDriver>,
    query: &str,
    options: &SearchOptions,
) -> DriverResult<SearchOutcome> {
    let market = options.market.clone().unwrap_or_else(search_market);
    let count = options.count.unwrap_or(5).clamp(1, 10);
    let timeout_ms = options.timeout_ms.unwrap_or(6_000);
    let order = match options.engine {
        Some(engine) => vec![engine],
        None => engine_order(
            options.mode.unwrap_or(SearchMode::Headless),
            options.order.as_deref().unwrap_or(""),
        ),
    };
    let mut attempts = Vec::new();
    for engine in order {
        let started = Instant::now();
        let url = search_url(engine, query, &market);
        if page.goto(&url, 60_000).await.is_err() {
            attempts.push(SearchAttempt {
                engine,
                ms: started.elapsed().as_millis() as u64,
                count: 0,
                blocked: Some(SearchBlock::Timeout),
            });
            continue;
        }
        let waited = wait_for_results(page, engine_config(engine), timeout_ms).await;
        if let Some(blocked) = waited.blocked {
            attempts.push(SearchAttempt {
                engine,
                ms: started.elapsed().as_millis() as u64,
                count: 0,
                blocked: Some(blocked),
            });
            continue;
        }
        let raw = read_results(page, engine_config(engine)).await;
        let mut results = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        for item in raw {
            if item.ad || (item.href.is_empty() && item.title.is_empty()) {
                continue;
            }
            let decoded = decode_result_href(engine, &item.href, &item.cite);
            let key = decoded
                .url
                .clone()
                .or_else(|| decoded.redirect.clone())
                .unwrap_or_else(|| item.title.clone());
            if key.is_empty() || !seen.insert(key) {
                continue;
            }
            let title = if !item.title.is_empty() {
                item.title
            } else if !decoded.host.is_empty() {
                decoded.host.clone()
            } else {
                item.href.clone()
            };
            results.push(SearchResult {
                title,
                url: decoded.url,
                host: decoded.host,
                snippet: item.snippet,
                redirect: decoded.redirect,
            });
            if results.len() >= count {
                break;
            }
        }
        if !results.is_empty() {
            attempts.push(SearchAttempt {
                engine,
                ms: started.elapsed().as_millis() as u64,
                count: results.len(),
                blocked: None,
            });
            return Ok(SearchOutcome {
                engine: Some(engine),
                query: query.to_owned(),
                results,
                attempts,
                tab: page.url().await,
            });
        }
        attempts.push(SearchAttempt {
            engine,
            ms: started.elapsed().as_millis() as u64,
            count: 0,
            blocked: Some(SearchBlock::Empty),
        });
    }
    Ok(SearchOutcome {
        engine: None,
        query: query.to_owned(),
        results: Vec::new(),
        attempts,
        tab: page.url().await,
    })
}
