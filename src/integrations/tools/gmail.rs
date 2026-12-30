use std::collections::HashMap;

use serde_json::{Map, Value};
use url::Url;

use super::super::google::GoogleService;
use super::encode_uri_component;
use super::fetch_json;
use super::text::{clip, decode_base64_url, html_to_text};
use crate::tools::ToolError;

const GMAIL_BODY_LIMIT: usize = 8000;

fn string_field(value: Option<&Value>) -> String {
    value
        .and_then(Value::as_str)
        .map(|text| text.trim().to_owned())
        .unwrap_or_default()
}

fn headers_of(raw: Option<&Value>) -> HashMap<String, String> {
    let mut headers = HashMap::new();
    let Some(items) = raw.and_then(Value::as_array) else {
        return headers;
    };
    for item in items {
        let Some(record) = item.as_object() else {
            continue;
        };
        let name = string_field(record.get("name")).to_lowercase();
        let value = string_field(record.get("value"));
        if !name.is_empty() && !value.is_empty() && !headers.contains_key(&name) {
            headers.insert(name, value);
        }
    }
    headers
}

fn find_message_body(part: &Value) -> (String, String) {
    let mut found = (String::new(), String::new());
    walk_part(part, &mut found);
    found
}

fn walk_part(part: &Value, found: &mut (String, String)) {
    let Some(record) = part.as_object() else {
        return;
    };
    if record.is_empty() {
        return;
    }
    let mime = string_field(record.get("mimeType")).to_lowercase();
    let decoded = record
        .get("body")
        .and_then(Value::as_object)
        .and_then(|body| body.get("data"))
        .and_then(Value::as_str)
        .map(decode_base64_url)
        .unwrap_or_default();
    if mime == "text/plain" && found.0.is_empty() {
        found.0 = decoded;
    } else if mime == "text/html" && found.1.is_empty() {
        found.1 = decoded;
    }
    if let Some(children) = record.get("parts").and_then(Value::as_array) {
        for child in children {
            walk_part(child, found);
        }
    }
}

fn summary_from_message(id: &str, message: &Map<String, Value>) -> Value {
    let headers = headers_of(
        message
            .get("payload")
            .and_then(Value::as_object)
            .and_then(|payload| payload.get("headers")),
    );
    let mut summary = Map::new();
    summary.insert("id".to_owned(), Value::String(id.to_owned()));
    for key in ["from", "subject", "date"] {
        if let Some(value) = headers.get(key) {
            summary.insert(key.to_owned(), Value::String(value.clone()));
        }
    }
    let snippet = string_field(message.get("snippet"));
    if !snippet.is_empty() {
        summary.insert("snippet".to_owned(), Value::String(snippet));
    }
    Value::Object(summary)
}

pub(super) async fn search(
    google: &GoogleService,
    query: &str,
    max_results: usize,
) -> Result<Value, ToolError> {
    let mut search_url = Url::parse(&format!("{}/users/me/messages", google.gmail_base_url()))
        .map_err(|error| ToolError::Failed(error.to_string()))?;
    search_url
        .query_pairs_mut()
        .append_pair("q", query)
        .append_pair("maxResults", &max_results.to_string());
    let listed = fetch_json(google, search_url.as_str(), "Gmail").await?;
    let ids: Vec<String> = listed
        .get("messages")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let id = string_field(item.get("id"));
                    (!id.is_empty()).then_some(id)
                })
                .collect()
        })
        .unwrap_or_default();
    let mut summaries = Vec::with_capacity(ids.len());
    for id in ids {
        let mut message_url = Url::parse(&format!(
            "{}/users/me/messages/{}",
            google.gmail_base_url(),
            encode_uri_component(&id)
        ))
        .map_err(|error| ToolError::Failed(error.to_string()))?;
        message_url
            .query_pairs_mut()
            .append_pair("format", "metadata")
            .append_pair("metadataHeaders", "From")
            .append_pair("metadataHeaders", "Subject")
            .append_pair("metadataHeaders", "Date");
        let message = fetch_json(google, message_url.as_str(), "Gmail").await?;
        summaries.push(summary_from_message(&id, &message));
    }
    Ok(Value::Array(summaries))
}

pub(super) async fn read(google: &GoogleService, id: &str) -> Result<Value, ToolError> {
    let mut message_url = Url::parse(&format!(
        "{}/users/me/messages/{}",
        google.gmail_base_url(),
        encode_uri_component(id)
    ))
    .map_err(|error| ToolError::Failed(error.to_string()))?;
    message_url.query_pairs_mut().append_pair("format", "full");
    let message = fetch_json(google, message_url.as_str(), "Gmail").await?;
    let payload = message
        .get("payload")
        .cloned()
        .unwrap_or_else(|| Value::Object(Map::new()));
    let headers = headers_of(payload.get("headers"));
    let found = find_message_body(&payload);
    let mut body = found.0.trim().to_owned();
    if body.is_empty() {
        let html = if !found.1.trim().is_empty() {
            found.1.trim().to_owned()
        } else {
            decode_base64_url(
                payload
                    .get("body")
                    .and_then(Value::as_object)
                    .and_then(|body| body.get("data"))
                    .and_then(Value::as_str)
                    .unwrap_or(""),
            )
            .trim()
            .to_owned()
        };
        body = if html.is_empty() {
            String::new()
        } else {
            html_to_text(&html)
        };
    }
    let (clipped, truncated) = clip(&body, GMAIL_BODY_LIMIT);
    let mut output = Map::new();
    let message_id = string_field(message.get("id"));
    output.insert(
        "id".to_owned(),
        Value::String(if message_id.is_empty() {
            id.to_owned()
        } else {
            message_id
        }),
    );
    for key in ["from", "to", "subject", "date"] {
        if let Some(value) = headers.get(key) {
            output.insert(key.to_owned(), Value::String(value.clone()));
        }
    }
    output.insert("body".to_owned(), Value::String(clipped));
    if truncated {
        output.insert("truncated".to_owned(), Value::Bool(true));
    }
    Ok(Value::Object(output))
}
