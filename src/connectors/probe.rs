//! Provider probes. Linking an account only asks for its model list; a model is called only when
//! the person tests a specific one. Errors never include the credential.

use std::collections::BTreeMap;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};

use super::catalog::{catalog_entry, provider_for};
use super::models::{ModelContext, fetch_catalog_models};
use super::transport::{ProbeRequestOptions, ProbeTransport};
use super::types::{ConnectorCredential, CredentialTest};
use crate::integrations::http::HttpRequest;

pub const PROBE_TIMEOUT_MS: u64 = 45_000;
const PROBE_PROMPT: &str = "Reply only: ok";

fn system_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

/// Asks for the model list. It informs, it never decides: a quota or an outage does not undo a link.
pub async fn test_credential(
    transport: &dyn ProbeTransport,
    credential: &ConnectorCredential,
) -> CredentialTest {
    test_credential_with_clock(transport, credential, &system_now_ms).await
}

pub async fn test_credential_with_clock(
    transport: &dyn ProbeTransport,
    credential: &ConnectorCredential,
    now: &(dyn Fn() -> u64 + Send + Sync),
) -> CredentialTest {
    let started = now();
    let Some(entry) = provider_for(&credential.provider) else {
        return CredentialTest {
            ok: false,
            model: String::new(),
            ms: 0,
            error: Some("the product does not know this provider's address".to_owned()),
        };
    };
    let mut env = credential.env.clone().unwrap_or_default();
    env.insert(credential.api_key_env.clone(), credential.api_key.clone());
    let mut catalog = BTreeMap::new();
    catalog.insert(credential.provider.clone(), catalog_entry(&entry));
    let ctx = ModelContext {
        catalog: &catalog,
        env: &env,
        redirect_error: credential.source.is_some(),
    };
    let listed = fetch_catalog_models(transport, &credential.provider, &ctx).await;
    let ms = now().saturating_sub(started);
    if listed.is_empty() {
        CredentialTest {
            ok: false,
            model: String::new(),
            ms,
            error: Some("the provider did not return its model list".to_owned()),
        }
    } else {
        CredentialTest {
            ok: true,
            model: String::new(),
            ms,
            error: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AddressProbe {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub api: Option<String>,
}

/// Probes a custom address with a specific model: an OpenAI-compatible API can be used without a
/// provider entry, and the person deserves to know before saving.
pub async fn test_address(transport: &dyn ProbeTransport, opts: AddressProbe) -> CredentialTest {
    test_address_with_clock(transport, &opts, &system_now_ms).await
}

pub async fn test_address_with_clock(
    transport: &dyn ProbeTransport,
    opts: &AddressProbe,
    now: &(dyn Fn() -> u64 + Send + Sync),
) -> CredentialTest {
    let started = now();
    let model = opts.model.clone();
    let api = opts
        .api
        .clone()
        .unwrap_or_else(|| "openai-completions".to_owned());
    let (path, body) = match api.as_str() {
        "openai-completions" => (
            "chat/completions",
            json!({
                "model": opts.model,
                "messages": [{ "role": "user", "content": PROBE_PROMPT }],
                "max_tokens": 32,
                "stream": true
            }),
        ),
        "openai-responses" => (
            "responses",
            json!({
                "model": opts.model,
                "input": PROBE_PROMPT,
                "max_output_tokens": 32,
                "stream": true
            }),
        ),
        other => {
            let ms = now().saturating_sub(started);
            return CredentialTest {
                ok: false,
                model,
                ms,
                error: Some(format!("provider api '{other}' is not supported yet")),
            };
        }
    };
    let base = opts.base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        let ms = now().saturating_sub(started);
        return CredentialTest {
            ok: false,
            model,
            ms,
            error: Some("the provider has no address".to_owned()),
        };
    }
    let mut headers = BTreeMap::new();
    headers.insert("content-type".to_owned(), "application/json".to_owned());
    if !opts.api_key.is_empty() {
        headers.insert(
            "authorization".to_owned(),
            format!("Bearer {}", opts.api_key),
        );
    }
    let request = HttpRequest {
        method: "POST".to_owned(),
        url: format!("{base}/{path}"),
        headers: headers.into_iter().collect(),
        body: Some(body.to_string()),
    };
    let options = ProbeRequestOptions {
        follow_redirects: true,
        timeout_ms: PROBE_TIMEOUT_MS,
    };
    let response = transport.send(request, options).await;
    let ms = now().saturating_sub(started);
    match response {
        Err(error) => CredentialTest {
            ok: false,
            model,
            ms,
            error: Some(redact_secret(&truncate_chars(&error, 300), &opts.api_key)),
        },
        Ok(response) => {
            let outcome = evaluate_model_response(response.status, &response.body, &opts.api_key);
            CredentialTest {
                ok: outcome.ok,
                model,
                ms,
                error: outcome.error,
            }
        }
    }
}

struct ModelOutcome {
    ok: bool,
    error: Option<String>,
}

#[derive(Default)]
struct ParsedResponse {
    text: String,
    finish_reason: Option<String>,
    error: Option<String>,
}

fn redact_secret(text: &str, secret: &str) -> String {
    if secret.is_empty() {
        return text.to_owned();
    }
    text.replace(secret, "[redacted]")
}

fn truncate_chars(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

fn error_message(value: &Value) -> Option<String> {
    let error = value.get("error")?;
    if let Some(message) = error
        .get("message")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|message| !message.is_empty())
    {
        return Some(message.to_owned());
    }
    error
        .as_str()
        .map(str::trim)
        .filter(|message| !message.is_empty())
        .map(str::to_owned)
}

fn content_text(content: Option<&Value>) -> Option<String> {
    match content? {
        Value::String(text) => Some(text.clone()),
        Value::Array(parts) => {
            let mut out = String::new();
            for part in parts {
                match part {
                    Value::String(text) => out.push_str(text),
                    Value::Object(fields) => {
                        if let Some(text) = fields.get("text").and_then(Value::as_str) {
                            out.push_str(text);
                        }
                    }
                    _ => {}
                }
            }
            (!out.is_empty()).then_some(out)
        }
        _ => None,
    }
}

fn parse_json_value(value: &Value) -> ParsedResponse {
    let mut parsed = ParsedResponse {
        error: error_message(value),
        ..ParsedResponse::default()
    };
    if let Some(choice) = value
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|choices| choices.first())
    {
        parsed.finish_reason = choice
            .get("finish_reason")
            .and_then(Value::as_str)
            .map(str::to_owned);
        parsed.text = content_text(choice.get("message").and_then(|m| m.get("content")))
            .or_else(|| content_text(choice.get("delta").and_then(|d| d.get("content"))))
            .unwrap_or_default();
    }
    if parsed.text.is_empty()
        && let Some(output) = value.get("output").and_then(Value::as_array)
    {
        for item in output {
            if let Some(text) = content_text(item.get("content")) {
                parsed.text.push_str(&text);
            } else if let Some(text) = item.get("text").and_then(Value::as_str) {
                parsed.text.push_str(text);
            }
        }
    }
    if parsed.text.is_empty()
        && let Some(text) = value.get("output_text").and_then(Value::as_str)
    {
        parsed.text = text.to_owned();
    }
    parsed
}

fn parse_stream(body: &str) -> ParsedResponse {
    let mut parsed = ParsedResponse::default();
    for line in body.lines() {
        let line = line.trim();
        let Some(data) = line.strip_prefix("data:") else {
            continue;
        };
        let data = data.trim();
        if data.is_empty() || data == "[DONE]" {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(data) else {
            continue;
        };
        match value.get("type").and_then(Value::as_str) {
            Some("response.output_text.delta") => {
                if let Some(delta) = value.get("delta").and_then(Value::as_str) {
                    parsed.text.push_str(delta);
                }
            }
            Some("response.completed") => {
                if parsed.text.is_empty()
                    && let Some(response) = value.get("response")
                {
                    parsed.text.push_str(&parse_json_value(response).text);
                }
            }
            Some("response.failed") | Some("error") => {
                if parsed.error.is_none() {
                    parsed.error = error_message(&value)
                        .or_else(|| value.get("response").and_then(error_message));
                }
            }
            _ => {}
        }
        if let Some(choice) = value
            .get("choices")
            .and_then(Value::as_array)
            .and_then(|choices| choices.first())
        {
            if let Some(content) = content_text(choice.get("delta").and_then(|d| d.get("content")))
            {
                parsed.text.push_str(&content);
            }
            if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
                parsed.finish_reason = Some(reason.to_owned());
            }
        }
        if parsed.error.is_none() {
            parsed.error = error_message(&value);
        }
    }
    parsed
}

fn parse_response(body: &str) -> ParsedResponse {
    let trimmed = body.trim();
    if (trimmed.starts_with('{') || trimmed.starts_with('['))
        && let Ok(value) = serde_json::from_str::<Value>(trimmed)
    {
        return parse_json_value(&value);
    }
    parse_stream(body)
}

fn provider_error_text(status: u16, body: &str) -> String {
    let raw = body.trim();
    if raw.is_empty() {
        return format!("the provider answered {status}");
    }
    if let Ok(value) = serde_json::from_str::<Value>(raw)
        && let Some(message) = value
            .get("error")
            .and_then(|error| error.get("message"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|message| !message.is_empty())
    {
        return message.to_owned();
    }
    raw.to_owned()
}

fn evaluate_model_response(status: u16, body: &str, secret: &str) -> ModelOutcome {
    if !(200..300).contains(&status) {
        let reason = provider_error_text(status, body);
        return ModelOutcome {
            ok: false,
            error: Some(redact_secret(&truncate_chars(&reason, 300), secret)),
        };
    }
    let parsed = parse_response(body);
    if !parsed.text.trim().is_empty() {
        return ModelOutcome {
            ok: true,
            error: None,
        };
    }
    if parsed.finish_reason.as_deref() == Some("length") {
        return ModelOutcome {
            ok: true,
            error: None,
        };
    }
    if let Some(error) = parsed.error {
        return ModelOutcome {
            ok: false,
            error: Some(redact_secret(&truncate_chars(&error, 300), secret)),
        };
    }
    ModelOutcome {
        ok: false,
        error: Some("the provider replied empty".to_owned()),
    }
}
