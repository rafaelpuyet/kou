//! Reads what Claude Code prints and turns it into the events of one model call after another.
use std::sync::Mutex;

use futures_util::stream::BoxStream;
use serde_json::{Map, Value};

use super::client::{
    FinishReason, NativeClientId, NativeEvent, NativeFailure, NativeUsage, native_error,
};
use super::event_queue::EventQueue;
use crate::llm::stream::StreamError;

const PLAN_LIMIT: &str = r"(?i)hit your|usage limit|usage credits|limit reached";

struct Call {
    id: String,
    name: String,
    input: String,
}

struct Parser {
    pending: String,
    usage: Map<String, Value>,
    reason: String,
    call: Option<Call>,
    begun: bool,
    thinking_shown: bool,
    plan_rejected: bool,
}

type NameOf = Box<dyn Fn(&str) -> String + Send + Sync>;

pub struct ClaudeStream {
    events: EventQueue,
    parser: Mutex<Parser>,
    name_of: Mutex<NameOf>,
}

fn count(value: Option<&Value>) -> u64 {
    value
        .and_then(Value::as_f64)
        .filter(|number| number.is_finite() && *number > 0.0)
        .map(|number| number.round() as u64)
        .unwrap_or(0)
}

fn usage_of(usage: &Map<String, Value>) -> NativeUsage {
    let input = count(usage.get("input_tokens"));
    let cache_read = count(usage.get("cache_read_input_tokens"));
    let cache_write = count(usage.get("cache_creation_input_tokens"));
    let output = count(usage.get("output_tokens"));
    NativeUsage {
        input_total: input + cache_read + cache_write,
        input_no_cache: input,
        cache_read,
        cache_write,
        output_total: output,
        output_text: None,
        output_reasoning: None,
    }
}

fn reason_of(value: &str) -> FinishReason {
    match value {
        "end_turn" | "stop_sequence" => FinishReason::Stop,
        "tool_use" => FinishReason::ToolCalls,
        "max_tokens" | "model_context_window_exceeded" => FinishReason::Length,
        "refusal" => FinishReason::ContentFilter,
        _ => FinishReason::Other,
    }
}

fn failure_of(error: &str) -> Option<(NativeFailure, &'static str)> {
    match error {
        "authentication_failed" => {
            Some((NativeFailure::SignedOut, "Claude Code is not signed in."))
        }
        "oauth_org_not_allowed" => Some((
            NativeFailure::NotAllowed,
            "This Claude account cannot be used here.",
        )),
        "account_on_hold" => Some((NativeFailure::NotAllowed, "This Claude account is on hold.")),
        "billing_error" => Some((NativeFailure::Limit, "The Claude plan has no usage left.")),
        "model_not_found" => Some((
            NativeFailure::NotAllowed,
            "This Claude plan does not offer the model.",
        )),
        "invalid_request" => Some((NativeFailure::NotAllowed, "Claude rejected the request.")),
        "overloaded" => Some((NativeFailure::Overloaded, "Claude is busy.")),
        "server_error" => Some((NativeFailure::Overloaded, "Claude is having problems.")),
        _ => None,
    }
}

impl Default for ClaudeStream {
    fn default() -> Self {
        ClaudeStream::new()
    }
}

impl ClaudeStream {
    pub fn new() -> Self {
        ClaudeStream {
            events: EventQueue::new(),
            parser: Mutex::new(Parser {
                pending: String::new(),
                usage: Map::new(),
                reason: String::new(),
                call: None,
                begun: false,
                thinking_shown: false,
                plan_rejected: false,
            }),
            name_of: Mutex::new(Box::new(|name| name.to_owned())),
        }
    }

    pub fn set_name_of<F>(&self, name_of: F)
    where
        F: Fn(&str) -> String + Send + Sync + 'static,
    {
        *self
            .name_of
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Box::new(name_of);
    }

    pub fn read(&self) -> BoxStream<'_, Result<NativeEvent, StreamError>> {
        self.events.read()
    }

    /// The first failure explains the rest.
    pub fn fail(&self, error: StreamError) {
        self.events.fail(error);
    }

    pub fn write(&self, chunk: &str) {
        let mut parser = self
            .parser
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let combined = format!("{}{chunk}", parser.pending);
        let mut lines: Vec<&str> = combined.split('\n').collect();
        parser.pending = lines.pop().unwrap_or("").to_owned();
        for line in lines {
            if line.trim().is_empty() {
                continue;
            }
            if let Ok(message) = serde_json::from_str::<Value>(line) {
                self.message(&mut parser, &message);
            }
        }
    }

    fn push(&self, event: NativeEvent) {
        self.events.push(event);
    }

    fn message(&self, parser: &mut Parser, message: &Value) {
        if message
            .get("parent_tool_use_id")
            .is_some_and(|value| !value.is_null())
        {
            return;
        }
        let kind = message.get("type").and_then(Value::as_str).unwrap_or("");
        match kind {
            "stream_event" => {
                if let Some(event) = message.get("event") {
                    self.stream(parser, event);
                }
            }
            "system" => match message.get("subtype").and_then(Value::as_str) {
                Some("thinking_tokens") if !parser.thinking_shown => {
                    self.push(NativeEvent::Reasoning(" ".to_owned()));
                }
                Some("model_fallback") => self.fail(native_error(
                    NativeClientId::Claude,
                    NativeFailure::NotAllowed,
                    "Claude rejected this model or the request.",
                )),
                _ => {}
            },
            "rate_limit_event" => {
                parser.plan_rejected = message
                    .get("rate_limit_info")
                    .and_then(|info| info.get("status"))
                    .and_then(Value::as_str)
                    == Some("rejected");
            }
            "assistant" => {
                if let Some(error) = message.get("error").and_then(Value::as_str) {
                    let detail = message
                        .get("message")
                        .map(Value::to_string)
                        .unwrap_or_default();
                    self.refused(parser, message, error, &detail);
                }
            }
            "result" => {
                let error = message.get("error").and_then(Value::as_str).unwrap_or("");
                let detail = message.get("result").and_then(Value::as_str).unwrap_or("");
                self.refused(parser, message, error, detail);
            }
            _ => {}
        }
    }

    fn refused(&self, parser: &Parser, message: &Value, error: &str, detail: &str) {
        let status = count(message.get("api_error_status"));
        // The harness asks for more output itself, from the finish of the call.
        if error == "max_output_tokens" {
            return;
        }
        let pattern = regex::Regex::new(PLAN_LIMIT).expect("plan limit regex");
        let limit = parser.plan_rejected || pattern.is_match(detail);
        let (failure, text) = if error == "rate_limit" {
            if limit {
                (NativeFailure::Limit, "The Claude plan has no usage left.")
            } else {
                (NativeFailure::Overloaded, "Claude is busy.")
            }
        } else if status == 400 || status == 413 {
            (NativeFailure::NotAllowed, "Claude rejected the request.")
        } else {
            failure_of(error).unwrap_or((NativeFailure::Failed, "Claude Code could not answer."))
        };
        self.fail(native_error(NativeClientId::Claude, failure, text));
    }

    fn stream(&self, parser: &mut Parser, event: &Value) {
        let kind = event.get("type").and_then(Value::as_str).unwrap_or("");
        match kind {
            "message_start" => {
                if parser.begun {
                    self.fail(native_error(
                        NativeClientId::Claude,
                        NativeFailure::Overloaded,
                        "Claude started its answer again.",
                    ));
                }
                parser.begun = true;
                parser.usage = event
                    .get("message")
                    .and_then(|message| message.get("usage"))
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default();
            }
            "content_block_start" => {
                let block = event.get("content_block").cloned().unwrap_or(Value::Null);
                parser.thinking_shown = false;
                if block.get("type").and_then(Value::as_str) == Some("tool_use") {
                    let raw_name = block.get("name").and_then(Value::as_str).unwrap_or("");
                    let name = (self
                        .name_of
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner()))(
                        raw_name
                    );
                    parser.call = Some(Call {
                        id: block
                            .get("id")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_owned(),
                        name,
                        input: String::new(),
                    });
                }
            }
            "content_block_delta" => {
                if let Some(delta) = event.get("delta") {
                    self.delta(parser, delta);
                }
            }
            "content_block_stop" => {
                if let Some(call) = parser.call.take() {
                    let input = if call.input.trim().is_empty() {
                        "{}".to_owned()
                    } else {
                        call.input
                    };
                    self.push(NativeEvent::ToolCall {
                        id: call.id,
                        name: call.name,
                        input,
                    });
                }
            }
            "message_delta" => {
                parser.reason = event
                    .get("delta")
                    .and_then(|delta| delta.get("stop_reason"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                if let Some(usage) = event.get("usage").and_then(Value::as_object) {
                    for (key, value) in usage {
                        if !value.is_null() {
                            parser.usage.insert(key.clone(), value.clone());
                        }
                    }
                }
            }
            "message_stop" => {
                parser.begun = false;
                let reason = reason_of(&parser.reason);
                let usage = usage_of(&parser.usage);
                self.push(NativeEvent::Finish {
                    reason,
                    usage: Some(usage),
                });
            }
            _ => {}
        }
    }

    fn delta(&self, parser: &mut Parser, delta: &Value) {
        match delta.get("type").and_then(Value::as_str) {
            Some("text_delta") => {
                if let Some(text) = delta
                    .get("text")
                    .and_then(Value::as_str)
                    .filter(|text| !text.is_empty())
                {
                    self.push(NativeEvent::Text(text.to_owned()));
                }
            }
            Some("thinking_delta") => {
                if let Some(thinking) = delta
                    .get("thinking")
                    .and_then(Value::as_str)
                    .filter(|text| !text.is_empty())
                {
                    parser.thinking_shown = true;
                    self.push(NativeEvent::Reasoning(thinking.to_owned()));
                }
            }
            Some("input_json_delta") => {
                if let Some(call) = parser.call.as_mut()
                    && let Some(partial) = delta.get("partial_json").and_then(Value::as_str)
                {
                    call.input.push_str(partial);
                }
            }
            _ => {}
        }
    }
}

#[allow(dead_code)]
fn _assert_json(_: Value) {}
