//! Model list and decision model resolution shared by connectors and probes. A caller injects
//! the catalog, environment and transport, so tests never touch the network.

use std::collections::BTreeMap;

use serde_json::Value;

use crate::integrations::http::HttpRequest;
use crate::llm::catalog::with_env_headers;
use crate::llm::{CatalogEntry, ProviderCatalog};

use super::transport::{ProbeRequestOptions, ProbeTransport};

/// Asking a provider for its model list is a menu, not work: short patience, no retry.
pub const MODELS_TIMEOUT_MS: u64 = 4_000;

pub fn zen_user_agent() -> String {
    format!("kou/{}", env!("CARGO_PKG_VERSION"))
}

/// Which OpenCode service an address belongs to: Go has its own path, the rest is Zen.
pub fn opencode_service(base_url: &str) -> Option<&'static str> {
    let url = url::Url::parse(base_url).ok()?;
    let host = url.host_str()?.to_ascii_lowercase();
    if host != "opencode.ai" && !host.ends_with(".opencode.ai") {
        return None;
    }
    let is_go = url.path().split('/').any(|segment| segment == "go");
    Some(if is_go { "go" } else { "zen" })
}

/// Rows of a published list that can be used from here. Zen lists every kind of model together.
pub fn served_models(base_url: &str, rows: &[Value]) -> Vec<Value> {
    if opencode_service(base_url) != Some("zen") {
        return rows
            .iter()
            .filter(|row| row.get("visibility").and_then(Value::as_str) != Some("hide"))
            .cloned()
            .collect();
    }
    rows.iter()
        .filter(|row| match row.get("type") {
            None => true,
            Some(Value::String(kind)) => kind == "chat",
            Some(_) => false,
        })
        .cloned()
        .collect()
}

/// Rows a provider publishes as decision models for the `systemone` endpoint.
pub fn decision_rows(rows: &[Value]) -> Vec<Value> {
    rows.iter()
        .filter(|row| row.get("type").and_then(Value::as_str) == Some("decision"))
        .cloned()
        .collect()
}

pub fn model_ids(rows: &[Value]) -> Vec<String> {
    let mut out = Vec::new();
    for row in rows {
        let Some(object) = row.as_object() else {
            continue;
        };
        let candidate = match object.get("id") {
            Some(Value::Null) | None => object.get("slug"),
            Some(value) => Some(value),
        };
        if let Some(Value::String(id)) = candidate
            && !id.trim().is_empty()
        {
            out.push(id.clone());
        }
    }
    out
}

fn expand_query(query: &str, env: &BTreeMap<String, String>) -> String {
    let mut out = String::new();
    let mut rest = query;
    while let Some(index) = rest.find('$') {
        out.push_str(&rest[..index]);
        let after = &rest[index + 1..];
        let len = after
            .chars()
            .take_while(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || *c == '_')
            .map(char::len_utf8)
            .sum::<usize>();
        if len > 0 {
            let name = &after[..len];
            if let Some(value) = env.get(name) {
                out.push_str(value);
            }
            rest = &after[len..];
        } else {
            out.push('$');
            rest = after;
        }
    }
    out.push_str(rest);
    out
}

pub struct ModelContext<'a> {
    pub catalog: &'a ProviderCatalog,
    pub env: &'a BTreeMap<String, String>,
    pub redirect_error: bool,
}

/// Rows published on `/models`, shared by the chat and decision model lists.
pub async fn published_model_rows(
    transport: &dyn ProbeTransport,
    name: &str,
    ctx: &ModelContext<'_>,
) -> Option<(Vec<Value>, String)> {
    let entry: &CatalogEntry = ctx.catalog.get(name)?;
    let base = entry.base_url.trim().trim_end_matches('/').to_owned();
    if base.is_empty() {
        return None;
    }
    let key = ctx
        .env
        .get(&entry.api_key_env)
        .map(String::as_str)
        .unwrap_or("");
    let query = expand_query(entry.models_query.as_deref().unwrap_or(""), ctx.env);
    let url = if query.trim().is_empty() {
        format!("{base}/models")
    } else {
        format!("{base}/models?{query}")
    };
    let mut headers = BTreeMap::new();
    if opencode_service(&base) == Some("zen") {
        headers.insert("user-agent".to_owned(), zen_user_agent());
    }
    if !key.is_empty() {
        headers.insert("authorization".to_owned(), format!("Bearer {key}"));
    }
    if let Some(extra) = with_env_headers(entry.headers.as_ref(), |name| ctx.env.get(name).cloned())
    {
        for (name, value) in extra {
            headers.insert(name, value);
        }
    }
    let request = HttpRequest {
        method: "GET".to_owned(),
        url,
        headers: headers.into_iter().collect(),
        body: None,
    };
    let options = ProbeRequestOptions {
        follow_redirects: !ctx.redirect_error,
        timeout_ms: MODELS_TIMEOUT_MS,
    };
    let response = transport.send(request, options).await.ok()?;
    if !(200..300).contains(&response.status) {
        return None;
    }
    let parsed: Value = serde_json::from_str(&response.body).ok()?;
    let rows = parsed
        .get("data")
        .and_then(Value::as_array)
        .or_else(|| parsed.get("models").and_then(Value::as_array))?;
    Some((rows.clone(), base))
}

/// Models a provider publishes: the catalog's own list when it has one, otherwise `/models`.
pub async fn fetch_catalog_models(
    transport: &dyn ProbeTransport,
    name: &str,
    ctx: &ModelContext<'_>,
) -> Vec<String> {
    let Some(entry) = ctx.catalog.get(name) else {
        return Vec::new();
    };
    if let Some(models) = &entry.models
        && !models.is_empty()
    {
        return models.clone();
    }
    let Some((rows, base)) = published_model_rows(transport, name, ctx).await else {
        return Vec::new();
    };
    model_ids(&served_models(&base, &rows))
}

/// Decision models a provider publishes (`type: "decision"`) or declares in its catalog entry.
pub async fn fetch_decision_models(
    transport: &dyn ProbeTransport,
    name: &str,
    ctx: &ModelContext<'_>,
) -> Vec<String> {
    let Some(entry) = ctx.catalog.get(name) else {
        return Vec::new();
    };
    if let Some(models) = &entry.decision_models
        && !models.is_empty()
    {
        return models.clone();
    }
    let Some((rows, _base)) = published_model_rows(transport, name, ctx).await else {
        return Vec::new();
    };
    model_ids(&decision_rows(&rows))
}
