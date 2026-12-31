//! Global decision model: one `{provider, model}` setting, a plain JSON POST to the provider's
//! `systemone` endpoint and a short validated `{model, answers}` reply.
use std::collections::BTreeMap;
use std::time::Duration;

use serde_json::{Map, Value, json};

use super::catalog::{ProviderCatalog, may_sign, with_env_headers};
use super::credentials::resolve_credential;
use super::opencode_zen::opencode_service;
use super::provider_plan::{ProviderContext, ProviderOptions, resolve_provider_plan};
use super::stream::Transport;

pub const DECISION_TIMEOUT_MS: u64 = 30_000;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DecisionModel {
    pub provider: String,
    pub model: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DecisionRequest {
    pub state: String,
    pub questions: Value,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DecisionAnswer {
    pub model: String,
    pub answers: Map<String, Value>,
}

pub struct DecisionOptions<'a> {
    pub env: &'a (dyn Fn(&str) -> Option<String> + Sync),
    pub catalog: &'a ProviderCatalog,
    pub timeout_ms: Option<u64>,
}

fn is_record(value: &Value) -> bool {
    value.is_object()
}

fn trimmed_string(record: &Value, key: &str) -> String {
    record
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_owned()
}

pub fn normalize_decision_model(raw: &Value) -> DecisionModel {
    if !is_record(raw) {
        return DecisionModel::default();
    }
    DecisionModel {
        provider: trimmed_string(raw, "provider"),
        model: trimmed_string(raw, "model"),
    }
}

impl From<&crate::config::ModelDecisionTarget> for DecisionModel {
    fn from(target: &crate::config::ModelDecisionTarget) -> Self {
        DecisionModel {
            provider: target.provider.trim().to_owned(),
            model: target.model.trim().to_owned(),
        }
    }
}

/// Endpoint derived from a provider base URL: the Zen service moves `/openai/` to
/// `/systemone/` and every provider appends `/systemone` to its API base.
pub fn decision_endpoint_for(base_url: &str) -> String {
    let base = base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return String::new();
    }
    if opencode_service(base) == Some("zen")
        && let Ok(mut url) = url::Url::parse(base)
    {
        let segments: Vec<&str> = url.path().split('/').collect();
        if let Some(index) = segments.iter().position(|segment| *segment == "openai") {
            let mut replaced = segments.clone();
            replaced[index] = "systemone";
            let mut joined = replaced.join("/");
            while joined.ends_with('/') {
                joined.pop();
            }
            url.set_path(&format!("{joined}/systemone"));
            return url.to_string();
        }
    }
    format!("{base}/systemone")
}

fn redact(text: &str) -> String {
    let mut out = String::new();
    for token in text.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
        }
        if token.starts_with("sk-") && token.len() > 8 {
            out.push_str("[REDACTED]");
        } else {
            out.push_str(token);
        }
    }
    out
}

fn short_error(text: &str) -> String {
    let clean = redact(text);
    let clean = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    if clean.chars().count() > 300 {
        let mut short: String = clean.chars().take(297).collect();
        short.push_str("...");
        short
    } else {
        clean
    }
}

fn provider_error(status: u16, body: Option<&Value>) -> String {
    if let Some(Value::Object(record)) = body {
        if let Some(error) = record.get("error") {
            if let Some(text) = error.as_str()
                && !text.trim().is_empty()
            {
                return short_error(text);
            }
            if let Value::Object(error) = error {
                for key in ["message", "type", "code"] {
                    if let Some(text) = error.get(key).and_then(Value::as_str)
                        && !text.trim().is_empty()
                    {
                        return short_error(text);
                    }
                }
            }
        }
        for key in ["message", "detail"] {
            if let Some(text) = record.get(key).and_then(Value::as_str)
                && !text.trim().is_empty()
            {
                return short_error(text);
            }
        }
    }
    format!("Decision model request failed (HTTP {status})")
}

pub async fn request_decision<T: Transport>(
    transport: &T,
    choice: &DecisionModel,
    request: &DecisionRequest,
    opts: &DecisionOptions<'_>,
) -> Result<DecisionAnswer, String> {
    let provider = choice.provider.trim();
    let model = choice.model.trim();
    if provider.is_empty() || model.is_empty() {
        return Err("No decision model is configured. Choose one in Settings → Models.".to_owned());
    }
    let plan = resolve_provider_plan(
        &ProviderOptions {
            model: format!("{provider}/{model}"),
            ..ProviderOptions::default()
        },
        opts.catalog,
        &ProviderContext::new(opts.env),
    )
    .map_err(|error| short_error(&error.to_string()))?;
    let base_url = plan.base_url.trim();
    if base_url.is_empty() {
        return Err(format!(
            "No endpoint configured for provider \"{provider}\""
        ));
    }
    let mut api_key = plan.api_key.trim().to_owned();
    let mut headers = plan.headers.clone().unwrap_or_default();
    if let Some(binding) = &plan.binding {
        let credential = resolve_credential(&binding.provider)
            .map_err(|error| short_error(&error))?
            .filter(|credential| !credential.api_key.trim().is_empty())
            .ok_or_else(|| {
                format!(
                    "credential for provider '{}' is no longer available",
                    binding.provider
                )
            })?;
        api_key = credential.api_key.trim().to_owned();
        if !may_sign(&credential, base_url, binding.endpoint_bound) {
            return Err(format!(
                "the credential for '{}' only signs its original endpoint",
                binding.provider
            ));
        }
        let merged = |name: &str| {
            credential
                .env
                .get(name)
                .cloned()
                .or_else(|| (opts.env)(name))
        };
        if let Some(template) = with_env_headers(binding.headers_template.as_ref(), merged) {
            for (name, value) in template {
                headers.insert(name, value);
            }
        }
    }
    let mut request_headers = BTreeMap::new();
    request_headers.insert("content-type".to_owned(), "application/json".to_owned());
    for (name, value) in headers {
        request_headers.insert(name, value);
    }
    if !api_key.is_empty() {
        request_headers.insert("authorization".to_owned(), format!("Bearer {api_key}"));
    }
    let body = serde_json::to_vec(&json!({
        "model": model,
        "state": request.state,
        "questions": request.questions,
    }))
    .map_err(|error| short_error(&error.to_string()))?;
    let url = decision_endpoint_for(base_url);
    let timeout = Duration::from_millis(opts.timeout_ms.unwrap_or(DECISION_TIMEOUT_MS));
    let response = tokio::time::timeout(timeout, transport.post(&url, request_headers, body))
        .await
        .map_err(|_| short_error("decision model request timed out"))?
        .map_err(|error| short_error(&error))?;
    let parsed: Option<Value> = if response.body.trim().is_empty() {
        None
    } else {
        match serde_json::from_str::<Value>(&response.body) {
            Ok(value) => Some(value),
            Err(_) => {
                if !(200..300).contains(&response.status) {
                    return Err(provider_error(response.status, None));
                }
                return Err("decision model returned an invalid response".to_owned());
            }
        }
    };
    if !(200..300).contains(&response.status) {
        return Err(provider_error(response.status, parsed.as_ref()));
    }
    let Some(Value::Object(body)) = parsed else {
        return Err("decision model returned an invalid response".to_owned());
    };
    let Some(Value::Object(answers)) = body.get("answers") else {
        return Err("decision model returned an invalid response".to_owned());
    };
    let returned_model = body
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .unwrap_or(model)
        .to_owned();
    Ok(DecisionAnswer {
        model: returned_model,
        answers: answers.clone(),
    })
}
