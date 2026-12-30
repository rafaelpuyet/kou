//! Rewrites the neutral history as the transcript that Claude Code resumes from.
use std::collections::{HashMap, HashSet};

use serde_json::{Value, json};

use super::claude_media::{CONTINUE, file_block, has_content, image_block, output_blocks};
use super::client::random_uuid;
use crate::llm::messages::{ChatMessage, ContentPart, UserContent};
use crate::llm::tool_output::ToolResultOutput;

#[derive(Debug, Clone, PartialEq)]
pub struct Turn {
    pub role: &'static str,
    pub content: Vec<Value>,
}

pub fn text(value: impl Into<String>) -> Value {
    json!({ "type": "text", "text": value.into() })
}

fn arguments_value(arguments: &str) -> Value {
    if arguments.trim().is_empty() {
        json!({})
    } else {
        serde_json::from_str(arguments).unwrap_or_else(|_| Value::String(arguments.to_owned()))
    }
}

/// `tool_name` gives the client's name of a tool; without tools the calls are told as text.
pub fn claude_turns(
    messages: &[ChatMessage],
    tool_name: Option<&dyn Fn(&str) -> String>,
) -> Vec<Turn> {
    let mut turns: Vec<Turn> = Vec::new();
    let mut used: HashSet<String> = HashSet::new();
    let mut open: HashMap<String, String> = HashMap::new();

    fn add(turns: &mut Vec<Turn>, role: &'static str, content: Vec<Value>) {
        let content: Vec<Value> = content.into_iter().filter(has_content).collect();
        if content.is_empty() {
            return;
        }
        if let Some(last) = turns.last_mut()
            && last.role == role
        {
            last.content.extend(content);
            return;
        }
        turns.push(Turn { role, content });
    }

    fn id_for(id: &str, used: &mut HashSet<String>) -> String {
        let cleaned: String = id
            .chars()
            .map(|character| {
                if character.is_ascii_alphanumeric() || character == '_' || character == '-' {
                    character
                } else {
                    '_'
                }
            })
            .take(60)
            .collect();
        let base = if cleaned.is_empty() {
            "call".to_owned()
        } else {
            cleaned
        };
        let mut unique = base.clone();
        let mut n = 2;
        while used.contains(&unique) {
            unique = format!("{base}_{n}");
            n += 1;
        }
        used.insert(unique.clone());
        unique
    }

    for message in messages {
        match message {
            ChatMessage::System { .. } => {}
            ChatMessage::User { content } => {
                let blocks: Vec<Value> = match content {
                    UserContent::Text(value) => vec![text(value.clone())],
                    UserContent::Parts(parts) => parts
                        .iter()
                        .map(|part| match part {
                            ContentPart::Text { text: value } => text(value.clone()),
                            ContentPart::ImageUrl { image_url } => image_block(&image_url.url),
                            ContentPart::File {
                                media_type,
                                filename,
                                data,
                            } => file_block(media_type, filename.as_deref(), data),
                        })
                        .collect(),
                };
                add(&mut turns, "user", blocks);
            }
            ChatMessage::Assistant {
                content,
                tool_calls,
                ..
            } => {
                let mut said: Vec<Value> = Vec::new();
                if let Some(value) = content
                    && !value.is_empty()
                {
                    said.push(text(value.clone()));
                }
                let mut calls: Vec<Value> = Vec::new();
                for call in tool_calls.iter().flatten() {
                    let input = arguments_value(&call.function.arguments);
                    match tool_name {
                        None => {
                            let printed = serde_json::to_string(&input).unwrap_or_default();
                            said.push(text(format!(
                                "[Called {} with {printed}]",
                                call.function.name
                            )));
                        }
                        Some(name_of) => {
                            let id = id_for(&call.id, &mut used);
                            open.insert(call.id.clone(), id.clone());
                            let input_object = if input.is_object() {
                                input
                            } else {
                                json!({ "input": input })
                            };
                            calls.push(json!({
                                "type": "tool_use",
                                "id": id,
                                "name": name_of(&call.function.name),
                                "input": input_object
                            }));
                        }
                    }
                }
                add(&mut turns, "assistant", [said, calls].concat());
            }
            ChatMessage::Tool {
                content,
                tool_call_id,
            } => {
                let output = ToolResultOutput::from_content(content);
                add_tool_result(
                    &mut turns,
                    &mut open,
                    tool_call_id,
                    "tool",
                    &output,
                    content.trim_start().starts_with("error:"),
                );
            }
            ChatMessage::ToolResult {
                tool_call_id,
                tool_name,
                output,
                ..
            } => {
                add_tool_result(
                    &mut turns,
                    &mut open,
                    tool_call_id,
                    tool_name.as_deref().unwrap_or("tool"),
                    output,
                    output.is_failure(),
                );
            }
        }
    }
    if turns.first().is_some_and(|turn| turn.role == "assistant") {
        turns.insert(
            0,
            Turn {
                role: "user",
                content: vec![text("[Earlier conversation]")],
            },
        );
    }
    turns
}

fn add_tool_result(
    turns: &mut Vec<Turn>,
    open: &mut HashMap<String, String>,
    tool_call_id: &str,
    tool_name: &str,
    output: &ToolResultOutput,
    failure: bool,
) {
    let id = open.get(tool_call_id).cloned();
    let blocks = output_blocks(output);
    let mut content = Vec::new();
    match id {
        None => {
            content.push(text(format!("[Result of {tool_name}]")));
            content.extend(blocks);
        }
        Some(id) => {
            let mut result = json!({
                "type": "tool_result",
                "tool_use_id": id,
                "content": blocks,
            });
            if failure && let Some(object) = result.as_object_mut() {
                object.insert("is_error".to_owned(), Value::Bool(true));
            }
            content.push(result);
        }
    }
    if content.is_empty() {
        return;
    }
    if let Some(last) = turns.last_mut()
        && last.role == "user"
    {
        last.content.extend(content);
        return;
    }
    turns.push(Turn {
        role: "user",
        content,
    });
}

/// What the client reads as its past, and what it is asked now.
pub fn split_turns(turns: &[Turn]) -> (Vec<Turn>, Vec<Value>) {
    let Some(last) = turns.last() else {
        return (Vec::new(), vec![text(CONTINUE)]);
    };
    if last.role != "user" {
        return (turns.to_vec(), vec![text(CONTINUE)]);
    }
    let settled: Vec<Value> = last
        .content
        .iter()
        .filter(|block| block.get("type").and_then(Value::as_str) == Some("tool_result"))
        .cloned()
        .collect();
    if settled.is_empty() {
        return (turns[..turns.len() - 1].to_vec(), last.content.clone());
    }
    let asked: Vec<Value> = last
        .content
        .iter()
        .filter(|block| block.get("type").and_then(Value::as_str) != Some("tool_result"))
        .cloned()
        .collect();
    let mut past = turns[..turns.len() - 1].to_vec();
    past.push(Turn {
        role: "user",
        content: settled,
    });
    let now = if asked.is_empty() {
        vec![text(CONTINUE)]
    } else {
        asked
    };
    (past, now)
}

pub fn transcript_of(
    past: &[Turn],
    session_id: &str,
    cwd: &str,
    model: &str,
    version: &str,
) -> String {
    let timestamp = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let mut parent_uuid: Option<String> = None;
    let mut out = String::new();
    for turn in past {
        let uuid = random_uuid();
        let message = if turn.role == "user" {
            json!({ "role": "user", "content": turn.content })
        } else {
            let stop_reason = if turn
                .content
                .iter()
                .any(|block| block.get("type").and_then(Value::as_str) == Some("tool_use"))
            {
                "tool_use"
            } else {
                "end_turn"
            };
            json!({
                "id": format!("msg_{}", uuid.replace('-', "")),
                "type": "message",
                "role": "assistant",
                "model": model,
                "content": turn.content,
                "stop_reason": stop_reason,
                "stop_sequence": null,
                "usage": { "input_tokens": 0, "output_tokens": 0 }
            })
        };
        let line = json!({
            "parentUuid": parent_uuid,
            "isSidechain": false,
            "userType": "external",
            "cwd": cwd,
            "sessionId": session_id,
            "version": version,
            "gitBranch": "",
            "type": turn.role,
            "uuid": uuid,
            "timestamp": timestamp,
            "message": message
        });
        parent_uuid = Some(uuid);
        out.push_str(&line.to_string());
        out.push('\n');
    }
    out
}
