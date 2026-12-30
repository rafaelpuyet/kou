//! Turns the neutral conversation into the history Grok's own client keeps on disk.
use serde_json::{Map, Value, json};

use super::antigravity_prompt::conversation_of;
use super::claude_history::Turn;
use super::grok_home::{OWN_TOOL, USE_TOOL};
use crate::llm::messages::{ChatMessage, ToolDefinition};

const NO_IMAGE_TEXT: &str = "[Image extracted from tool result above]";

fn text_of(blocks: &[Value]) -> String {
    blocks
        .iter()
        .filter(|block| block.get("type").and_then(Value::as_str) == Some("text"))
        .filter_map(|block| block.get("text").and_then(Value::as_str))
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn content_of(blocks: &[Value]) -> Vec<Value> {
    blocks
        .iter()
        .map(|block| {
            if block.get("type").and_then(Value::as_str) != Some("image") {
                return json!({
                    "type": "text",
                    "text": block.get("text").and_then(Value::as_str).unwrap_or("")
                });
            }
            let source = block.get("source").cloned().unwrap_or(Value::Null);
            let media = source
                .get("media_type")
                .and_then(Value::as_str)
                .unwrap_or("image/png");
            let data = source.get("data").and_then(Value::as_str).unwrap_or("");
            json!({
                "type": "image",
                "url": format!("data:{media};base64,{data}")
            })
        })
        .collect()
}

/// Also the new message goes here: in a request the client would obey a word after / and open a path after @.
pub fn history_of(messages: &[ChatMessage]) -> Vec<Value> {
    let (past, now) = conversation_of(messages);
    let mut turns = past;
    turns.push(Turn {
        role: "user",
        content: now,
    });
    let mut asked = 0usize;
    let mut out: Vec<Value> = Vec::new();
    for turn in turns {
        if turn.role == "assistant" {
            let calls: Vec<Value> = turn
                .content
                .iter()
                .filter(|block| block.get("type").and_then(Value::as_str) == Some("tool_use"))
                .map(|block| {
                    let name = block.get("name").and_then(Value::as_str).unwrap_or("");
                    let input = block.get("input").cloned().unwrap_or_else(|| json!({}));
                    json!({
                        "id": block.get("id").cloned().unwrap_or(Value::Null),
                        "name": USE_TOOL,
                        "arguments": json!({
                            "tool_name": format!("{OWN_TOOL}{name}"),
                            "tool_input": input
                        }).to_string()
                    })
                })
                .collect();
            let mut entry = Map::new();
            entry.insert("type".to_owned(), Value::String("assistant".to_owned()));
            entry.insert("content".to_owned(), Value::String(text_of(&turn.content)));
            if !calls.is_empty() {
                entry.insert("tool_calls".to_owned(), Value::Array(calls));
            }
            out.push(Value::Object(entry));
            continue;
        }
        let results: Vec<&Value> = turn
            .content
            .iter()
            .filter(|block| block.get("type").and_then(Value::as_str) == Some("tool_result"))
            .collect();
        let images: Vec<Value> = results
            .iter()
            .flat_map(|result| {
                result
                    .get("content")
                    .and_then(Value::as_array)
                    .map(|parts| {
                        let only_images: Vec<Value> = parts
                            .iter()
                            .filter(|part| {
                                part.get("type").and_then(Value::as_str) == Some("image")
                            })
                            .cloned()
                            .collect();
                        content_of(&only_images)
                    })
                    .unwrap_or_default()
            })
            .collect();
        let said: Vec<Value> = turn
            .content
            .iter()
            .filter(|block| block.get("type").and_then(Value::as_str) != Some("tool_result"))
            .cloned()
            .collect();
        for result in results {
            let parts = result
                .get("content")
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let prefix = if result.get("is_error").and_then(Value::as_bool) == Some(true) {
                "Error: "
            } else {
                ""
            };
            out.push(json!({
                "type": "tool_result",
                "tool_call_id": result.get("tool_use_id").cloned().unwrap_or(Value::Null),
                "content": format!("{prefix}{}", text_of(parts))
            }));
        }
        for image in images {
            out.push(json!({
                "type": "user",
                "content": [{ "type": "text", "text": NO_IMAGE_TEXT }, image]
            }));
        }
        if !said.is_empty() {
            out.push(json!({
                "type": "user",
                "content": content_of(&said),
                "prompt_index": asked
            }));
            asked += 1;
        }
    }
    out
}

/// The client only lets the model reach a tool through one of its own, so the model has to know them beforehand.
pub fn system_with(system: &str, tools: &[ToolDefinition]) -> String {
    if tools.is_empty() {
        return system.to_owned();
    }
    let listed: Vec<String> = tools
        .iter()
        .map(|tool| {
            let mut item = Map::new();
            item.insert(
                "tool_name".to_owned(),
                Value::String(format!("{OWN_TOOL}{}", tool.function.name)),
            );
            if let Some(description) = &tool.function.description {
                item.insert("description".to_owned(), Value::String(description.clone()));
            }
            item.insert("tool_input".to_owned(), tool.function.parameters.clone());
            Value::Object(item).to_string()
        })
        .collect();
    format!(
        "{system}\n\n# Calling your tools\n\nYou reach every tool named in these instructions through `{USE_TOOL}`: give its `tool_name` and its arguments in `tool_input`, following the schema below. This list is complete, so there is nothing to search for first. Independent calls can go together in one step.\n\n{}",
        listed.join("\n")
    )
}
