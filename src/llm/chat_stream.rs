//! Chat-completions stream state: text and reasoning are forwarded as they arrive, tool calls
//! are accumulated until the provider finishes them.
use std::collections::BTreeMap;

use serde::Deserialize;

use super::messages::{TokenUsage, ToolCall, ToolFunction};
use super::stream::{StreamError, StreamEvent, StreamOutcome};

pub(crate) struct ChatStream {
    outcome: StreamOutcome,
    partial: BTreeMap<u32, PartialToolCall>,
}

impl ChatStream {
    pub(crate) fn new() -> Self {
        ChatStream {
            outcome: StreamOutcome::default(),
            partial: BTreeMap::new(),
        }
    }

    pub(crate) fn push(
        &mut self,
        payload: &str,
        on_event: &mut dyn FnMut(StreamEvent),
    ) -> Result<(), StreamError> {
        let Ok(chunk) = serde_json::from_str::<Chunk>(payload) else {
            return Ok(());
        };
        if let Some(error) = chunk.error {
            let code = match &error["code"] {
                serde_json::Value::String(code) => Some(code.clone()),
                serde_json::Value::Number(code) => Some(code.to_string()),
                _ => error["type"].as_str().map(str::to_owned),
            };
            let message = error["message"].as_str().or(error.as_str());
            return Err(StreamError::from_provider_error(
                code.as_deref(),
                message.unwrap_or_default(),
            ));
        }
        if let Some(usage) = chunk.usage {
            self.outcome.usage = usage;
            on_event(StreamEvent::Usage(usage));
        }
        let mut finished = false;
        for choice in chunk.choices {
            if let Some(reason) = choice.finish_reason {
                self.outcome.finish_reason = Some(reason);
                finished = true;
            }
            if let Some(text) = choice.delta.content
                && !text.is_empty()
            {
                self.outcome.text.push_str(&text);
                on_event(StreamEvent::Text(text));
            }
            if let Some(reasoning) = choice.delta.reasoning_content
                && !reasoning.is_empty()
            {
                self.outcome.reasoning.push_str(&reasoning);
                on_event(StreamEvent::Reasoning(reasoning));
            }
            for call in choice.delta.tool_calls {
                let entry = self.partial.entry(call.index).or_default();
                if let Some(id) = call.id {
                    entry.id = id;
                }
                if let Some(function) = call.function {
                    if let Some(name) = function.name {
                        entry.name = name;
                    }
                    if let Some(arguments) = function.arguments {
                        entry.arguments.push_str(&arguments);
                    }
                }
            }
        }
        if finished {
            self.flush_tool_calls(on_event);
        }
        Ok(())
    }

    pub(crate) fn finish(&mut self, on_event: &mut dyn FnMut(StreamEvent)) -> StreamOutcome {
        self.flush_tool_calls(on_event);
        std::mem::take(&mut self.outcome)
    }

    fn flush_tool_calls(&mut self, on_event: &mut dyn FnMut(StreamEvent)) {
        for (_, call) in std::mem::take(&mut self.partial) {
            if call.name.is_empty() {
                continue;
            }
            let tool_call = ToolCall {
                id: if call.id.is_empty() {
                    format!("call_{}", self.outcome.tool_calls.len())
                } else {
                    call.id
                },
                kind: "function".to_owned(),
                function: ToolFunction {
                    name: call.name,
                    arguments: call.arguments,
                },
            };
            on_event(StreamEvent::ToolCall(tool_call.clone()));
            self.outcome.tool_calls.push(tool_call);
        }
    }
}

#[derive(Debug, Default)]
struct PartialToolCall {
    id: String,
    name: String,
    arguments: String,
}

#[derive(Debug, Deserialize)]
struct Chunk {
    #[serde(default)]
    error: Option<serde_json::Value>,
    #[serde(default)]
    choices: Vec<ChunkChoice>,
    #[serde(default)]
    usage: Option<TokenUsage>,
}

#[derive(Debug, Deserialize)]
struct ChunkChoice {
    #[serde(default)]
    delta: ChunkDelta,
    #[serde(default)]
    finish_reason: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct ChunkDelta {
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    reasoning_content: Option<String>,
    #[serde(default)]
    tool_calls: Vec<ChunkToolCall>,
}

#[derive(Debug, Deserialize)]
struct ChunkToolCall {
    #[serde(default)]
    index: u32,
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    function: Option<ChunkFunction>,
}

#[derive(Debug, Deserialize)]
struct ChunkFunction {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    arguments: Option<String>,
}
