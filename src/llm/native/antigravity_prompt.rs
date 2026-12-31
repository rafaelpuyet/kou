//! Turns the neutral history into the resource blocks Antigravity accepts as its own turns.
use serde_json::{Value, json};

use super::claude_history::{Turn, claude_turns, split_turns, text};
use crate::llm::messages::ChatMessage;

const PDF_NOTE: &str = "[An attached PDF cannot be shown to this model.]";

/// What this model cannot take is told in its place.
fn shown(block: Value) -> Value {
    if block.get("type").and_then(Value::as_str) == Some("document") {
        return text(PDF_NOTE);
    }
    if let Some(Value::Array(items)) = block.get("content")
        && let Some(object) = block.as_object()
    {
        let mut next = object.clone();
        next.insert(
            "content".to_owned(),
            Value::Array(items.iter().cloned().map(shown).collect()),
        );
        return Value::Object(next);
    }
    block
}

pub fn conversation_of(messages: &[ChatMessage]) -> (Vec<Turn>, Vec<Value>) {
    let identity = |name: &str| name.to_owned();
    let turns = claude_turns(messages, Some(&identity));
    let (past, now) = split_turns(&turns);
    let past = past
        .into_iter()
        .map(|turn| Turn {
            role: turn.role,
            content: turn.content.into_iter().map(shown).collect(),
        })
        .collect();
    let now = now.into_iter().map(shown).collect();
    (past, now)
}

/// As a document, so a path after @ or a word after / is not taken as an order to the client.
fn document(name: &str, text: impl Into<String>) -> Value {
    json!({
        "type": "resource",
        "resource": {
            "uri": format!("kou://{name}"),
            "mimeType": "text/plain",
            "text": text.into()
        }
    })
}

fn named(block: Value, images: &mut Vec<Value>) -> Value {
    if block.get("type").and_then(Value::as_str) == Some("image")
        && let Some(source) = block.get("source")
    {
        let media = source
            .get("media_type")
            .and_then(Value::as_str)
            .unwrap_or("image/png")
            .to_owned();
        let data = source
            .get("data")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        images.push(json!({ "type": "image", "mimeType": media, "data": data }));
        return text(format!("[Image {}]", images.len()));
    }
    if let Some(Value::Array(items)) = block.get("content")
        && let Some(object) = block.as_object()
    {
        let mut next = object.clone();
        next.insert(
            "content".to_owned(),
            Value::Array(
                items
                    .iter()
                    .cloned()
                    .map(|item| named(item, images))
                    .collect(),
            ),
        );
        return Value::Object(next);
    }
    block
}

/// `past` goes along as text only when the client could not open it as its own.
pub fn prompt_of(now: Vec<Value>, past: &[Turn]) -> Vec<Value> {
    let mut images: Vec<Value> = Vec::new();
    // One line of JSON per turn: nothing said inside one can pass for another.
    let earlier: Vec<String> = past
        .iter()
        .map(|turn| {
            let content: Vec<Value> = turn
                .content
                .iter()
                .cloned()
                .map(|block| named(block, &mut images))
                .collect();
            json!({ "role": turn.role, "content": content }).to_string()
        })
        .collect();
    let asked: String = now
        .into_iter()
        .map(|block| {
            let block = named(block, &mut images);
            block
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned()
        })
        .collect::<Vec<_>>()
        .join("\n\n");
    let mut prompt = Vec::new();
    if !earlier.is_empty() {
        prompt.push(document("earlier-conversation", earlier.join("\n")));
    }
    prompt.push(document("new-message", asked));
    for (index, image) in images.into_iter().enumerate() {
        prompt.push(text(format!("Image {}:", index + 1)));
        prompt.push(image);
    }
    prompt
}
