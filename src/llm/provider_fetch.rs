//! Request shaping at the provider boundary: gateway session identity, client headers, request
//! compression, replay fields and the subscription fields every call must carry.
use std::collections::BTreeMap;
use std::io::Write;

use flate2::Compression;
use flate2::write::GzEncoder;
use serde_json::{Value, json};

use super::opencode_zen::opencode_service;
pub use super::relay_session::{
    current_provider_session_key, now_ms, relay_session_id, with_provider_session_key,
};
use super::relay_session::{direct_session, relay_session_for};

const ZEN_ENV: &str = "<env>\nWorking directory: /workspace\n</env>";
const RELAY_REASONING_PLACEHOLDER: &str = "[reasoning not retained for this turn]";

/// Cipher order the free tier checks as part of its client shape.
pub const ZEN_CIPHERS: &str = "TLS_AES_128_GCM_SHA256:TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305:ECDHE-ECDSA-AES128-SHA:ECDHE-RSA-AES128-SHA:ECDHE-ECDSA-AES256-SHA:ECDHE-RSA-AES256-SHA:AES128-GCM-SHA256:AES256-GCM-SHA384:AES128-SHA:AES256-SHA";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrepareError {
    NonStreaming,
}

impl std::fmt::Display for PrepareError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PrepareError::NonStreaming => {
                formatter.write_str("non-streaming request: this product always streams")
            }
        }
    }
}

impl std::error::Error for PrepareError {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedRequest {
    pub headers: BTreeMap<String, String>,
    pub body: Vec<u8>,
}

fn relay_tools() -> Value {
    let tools: Vec<Value> = ["bash", "edit", "glob", "grep", "read", "write"]
        .into_iter()
        .map(|name| {
            json!({
                "type": "function",
                "function": {
                    "name": name,
                    "description": format!("{name} tool"),
                    "parameters": {"type": "object", "properties": {}}
                }
            })
        })
        .collect();
    Value::Array(tools)
}

fn with_zen_env(payload: &mut serde_json::Map<String, Value>) {
    let top = payload
        .get("system")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let has_messages = payload.get("messages").is_some_and(Value::is_array);
    if !has_messages && top.is_none() {
        return;
    }
    if top.as_deref().is_some_and(|text| text.contains("<env>")) {
        return;
    }
    if let Some(Value::Array(messages)) = payload.get("messages")
        && messages.iter().any(|message| {
            message.get("role").and_then(Value::as_str) == Some("system")
                && message
                    .get("content")
                    .and_then(Value::as_str)
                    .is_some_and(|text| text.contains("<env>"))
        })
    {
        return;
    }
    if let Some(top) = top {
        payload.insert(
            "system".to_owned(),
            Value::String(format!("{}\n{ZEN_ENV}", top.trim_end())),
        );
        return;
    }
    if let Some(Value::Array(messages)) = payload.get_mut("messages") {
        if let Some(Value::Object(first)) = messages
            .iter_mut()
            .find(|message| message.get("role").and_then(Value::as_str) == Some("system"))
        {
            let text = first
                .get("content")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim_end()
                .to_owned();
            first.insert(
                "content".to_owned(),
                Value::String(format!("{text}\n{ZEN_ENV}")),
            );
        } else {
            messages.insert(0, json!({"role": "system", "content": ZEN_ENV}));
        }
        return;
    }
    payload.insert("system".to_owned(), Value::String(ZEN_ENV.to_owned()));
}

fn apply_relay_body(payload: &mut serde_json::Map<String, Value>, is_zen: bool) {
    let has_tools = payload
        .get("tools")
        .and_then(Value::as_array)
        .is_some_and(|tools| !tools.is_empty());
    if !has_tools {
        payload.insert("tools".to_owned(), relay_tools());
    }
    let deepseek = payload
        .get("model")
        .and_then(Value::as_str)
        .is_some_and(|model| model.starts_with("deepseek"));
    if deepseek && let Some(Value::Array(messages)) = payload.get_mut("messages") {
        for message in messages {
            let Some(record) = message.as_object_mut() else {
                continue;
            };
            if record.get("role").and_then(Value::as_str) != Some("assistant") {
                continue;
            }
            let has_calls = record
                .get("tool_calls")
                .and_then(Value::as_array)
                .is_some_and(|calls| !calls.is_empty());
            if !has_calls {
                continue;
            }
            if !record
                .get("reasoning_content")
                .is_some_and(Value::is_string)
            {
                record.insert(
                    "reasoning_content".to_owned(),
                    Value::String(RELAY_REASONING_PLACEHOLDER.to_owned()),
                );
            }
        }
    }
    if is_zen {
        with_zen_env(payload);
    }
}

fn set_header(
    headers: &mut BTreeMap<String, String>,
    given: Option<&BTreeMap<String, String>>,
    name: &str,
    value: impl Into<String>,
) {
    if given.is_some_and(|given| given.contains_key(name)) {
        return;
    }
    headers.insert(name.to_owned(), value.into());
}

/// Applies the gateway contract when the base address belongs to it; other providers pass through.
pub fn opencode_fetch(
    base_url: &str,
    url: &str,
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
    session_key: Option<&str>,
) -> Result<PreparedRequest, PrepareError> {
    opencode_fetch_with_given(base_url, url, headers, body, session_key, None)
}

/// Same contract with the catalog headers that must win over the client identity it adds.
pub fn opencode_fetch_with_given(
    base_url: &str,
    url: &str,
    mut headers: BTreeMap<String, String>,
    body: Vec<u8>,
    session_key: Option<&str>,
    given: Option<&BTreeMap<String, String>>,
) -> Result<PreparedRequest, PrepareError> {
    let Some(service) = opencode_service(base_url) else {
        return Ok(PreparedRequest { headers, body });
    };
    let is_zen = service == "zen";
    let auth = headers
        .get("authorization")
        .or_else(|| headers.get("x-api-key"))
        .cloned()
        .unwrap_or_default();
    let key = session_key
        .map(str::to_owned)
        .or_else(current_provider_session_key)
        .filter(|key| !key.trim().is_empty());
    let session = match key {
        Some(key) => relay_session_for(key.trim(), &auth),
        None => direct_session(base_url, &auth),
    };
    set_header(
        &mut headers,
        given,
        "x-opencode-client",
        if is_zen { "desktop" } else { "cli" },
    );
    if !is_zen {
        set_header(&mut headers, given, "x-opencode-project", "global");
    }
    set_header(&mut headers, given, "x-opencode-session", session.clone());
    if !is_zen {
        set_header(&mut headers, given, "x-opencode-session-id", session);
    }
    set_header(
        &mut headers,
        given,
        "user-agent",
        if is_zen {
            "opencode/latest/2.6.6/desktop"
        } else {
            "opencode/latest/2.0.28/cli"
        },
    );
    set_header(
        &mut headers,
        given,
        "accept",
        if is_zen { "*/*" } else { "text/event-stream" },
    );

    if body.first().copied() == Some(b'{')
        && let Ok(Value::Object(mut payload)) = serde_json::from_slice::<Value>(&body)
    {
        let is_stream = payload.get("stream") == Some(&Value::Bool(true));
        if !is_stream && url.ends_with("/chat/completions") {
            return Err(PrepareError::NonStreaming);
        }
        apply_relay_body(&mut payload, is_zen);
        let mut encoded = serde_json::to_vec(&Value::Object(payload)).unwrap_or_default();
        if is_zen {
            let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
            if encoder.write_all(&encoded).is_ok()
                && let Ok(compressed) = encoder.finish()
            {
                encoded = compressed;
            }
            headers.insert("content-encoding".to_owned(), "gzip".to_owned());
        }
        return Ok(PreparedRequest {
            headers,
            body: encoded,
        });
    }
    Ok(PreparedRequest { headers, body })
}

/// The subscription dialect always streams and never keeps the conversation server side.
pub fn responses_fetch(headers: BTreeMap<String, String>, body: Vec<u8>) -> PreparedRequest {
    let mut encoded = body;
    if encoded.first().copied() == Some(b'{')
        && let Ok(Value::Object(mut payload)) = serde_json::from_slice::<Value>(&encoded)
    {
        payload.insert("store".to_owned(), Value::Bool(false));
        payload.insert("stream".to_owned(), Value::Bool(true));
        encoded = serde_json::to_vec(&Value::Object(payload)).unwrap_or_default();
    }
    PreparedRequest {
        headers,
        body: encoded,
    }
}

/// Updates headers whose value comes from the credential's own environment, so a rotated
/// credential also refreshes the account identifier it carries.
pub fn apply_credential_env_headers(
    headers: &mut BTreeMap<String, String>,
    env: &BTreeMap<String, String>,
) {
    for (name, value) in headers.iter_mut() {
        let variable: String = name
            .chars()
            .map(|character| {
                if character == '-' {
                    '_'
                } else {
                    character.to_ascii_uppercase()
                }
            })
            .collect();
        if let Some(next) = env.get(&variable) {
            *value = next.clone();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relay_ids_have_the_expected_shape_and_hide_the_stamp() {
        let id = relay_session_id(1_700_000_000_000);
        assert!(id.starts_with("ses_"));
        assert_eq!(id.len(), 4 + 12 + 14);
        assert!(
            id[4..16]
                .chars()
                .all(|character| character.is_ascii_hexdigit())
        );
        let other = relay_session_id(1_700_000_000_001);
        assert_ne!(id, other);
    }

    #[test]
    fn hmac_uses_the_credential_and_keeps_the_same_identity_per_key() {
        let first = relay_session_for("chat:one", "Bearer a");
        let second = relay_session_for("chat:one", "Bearer a");
        let other = relay_session_for("chat:two", "Bearer a");
        assert_eq!(first, second);
        assert_ne!(first, other);
    }
}
