//! The OpenAI Responses dialect: `POST /responses` and its event stream, mapped onto the same
//! request messages and stream events the chat-completions dialect uses.
use serde_json::Value;

use super::messages::{PromptTokenDetails, TokenUsage, ToolCall, ToolFunction};
use super::stream::{StreamError, StreamEvent, StreamOutcome};

struct PendingCall {
    item_id: String,
    call_id: String,
    name: String,
    arguments: String,
}

impl PendingCall {
    fn empty(item_id: &str) -> Self {
        PendingCall {
            item_id: item_id.to_owned(),
            call_id: String::new(),
            name: String::new(),
            arguments: String::new(),
        }
    }
}

pub(crate) struct ResponsesStream {
    outcome: StreamOutcome,
    pending: Vec<PendingCall>,
}

impl ResponsesStream {
    pub(crate) fn new() -> Self {
        ResponsesStream {
            outcome: StreamOutcome::default(),
            pending: Vec::new(),
        }
    }

    pub(crate) fn push(
        &mut self,
        event_name: Option<&str>,
        payload: &str,
        on_event: &mut dyn FnMut(StreamEvent),
    ) -> Result<(), StreamError> {
        let Ok(event) = serde_json::from_str::<Value>(payload) else {
            return Ok(());
        };
        let kind = event
            .get("type")
            .and_then(Value::as_str)
            .or(event_name)
            .unwrap_or("");
        match kind {
            "response.output_text.delta" => {
                if let Some(delta) = event.get("delta").and_then(Value::as_str)
                    && !delta.is_empty()
                {
                    self.outcome.text.push_str(delta);
                    on_event(StreamEvent::Text(delta.to_owned()));
                }
            }
            "response.reasoning_summary_text.delta"
            | "response.reasoning.delta"
            | "response.reasoning_text.delta" => {
                if let Some(delta) = event.get("delta").and_then(Value::as_str)
                    && !delta.is_empty()
                {
                    self.outcome.reasoning.push_str(delta);
                    on_event(StreamEvent::Reasoning(delta.to_owned()));
                }
            }
            "response.output_item.added" => {
                if let Some(item) = function_call_item(&event) {
                    self.upsert_item(item);
                }
            }
            "response.function_call_arguments.delta" => {
                if let Some(delta) = event.get("delta").and_then(Value::as_str) {
                    let item_id = event
                        .get("item_id")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    if let Some(call) = self.pending.iter_mut().find(|call| call.item_id == item_id)
                    {
                        call.arguments.push_str(delta);
                    } else {
                        let mut call = PendingCall::empty(item_id);
                        call.arguments.push_str(delta);
                        self.pending.push(call);
                    }
                }
            }
            "response.output_item.done" => {
                if let Some(item) = function_call_item(&event) {
                    self.finish_item(item, on_event);
                }
            }
            "response.completed" => {
                if let Some(usage) = event
                    .get("response")
                    .and_then(|response| response.get("usage"))
                {
                    let usage = parse_usage(usage);
                    self.outcome.usage = usage;
                    on_event(StreamEvent::Usage(usage));
                }
                self.flush_pending(on_event);
                self.outcome.finish_reason = Some(if self.outcome.tool_calls.is_empty() {
                    "stop".to_owned()
                } else {
                    "tool_calls".to_owned()
                });
            }
            "error" => return Err(error_from_value(&event)),
            "response.failed" => {
                let response = event.get("response").unwrap_or(&event);
                return Err(error_from_value(response));
            }
            _ => {}
        }
        Ok(())
    }

    pub(crate) fn finish(
        &mut self,
        on_event: &mut dyn FnMut(StreamEvent),
    ) -> Result<StreamOutcome, StreamError> {
        self.flush_pending(on_event);
        Ok(std::mem::take(&mut self.outcome))
    }

    fn upsert_item(&mut self, item: &Value) {
        let item_id = item.get("id").and_then(Value::as_str).unwrap_or_default();
        let call_id = item
            .get("call_id")
            .and_then(Value::as_str)
            .unwrap_or(item_id);
        let name = item.get("name").and_then(Value::as_str).unwrap_or_default();
        let arguments = item
            .get("arguments")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if let Some(call) = self.pending.iter_mut().find(|call| call.item_id == item_id) {
            if !call_id.is_empty() {
                call.call_id = call_id.to_owned();
            }
            if !name.is_empty() {
                call.name = name.to_owned();
            }
            if !arguments.is_empty() {
                call.arguments = arguments.to_owned();
            }
        } else {
            self.pending.push(PendingCall {
                item_id: item_id.to_owned(),
                call_id: call_id.to_owned(),
                name: name.to_owned(),
                arguments: arguments.to_owned(),
            });
        }
    }

    fn finish_item(&mut self, item: &Value, on_event: &mut dyn FnMut(StreamEvent)) {
        let item_id = item.get("id").and_then(Value::as_str).unwrap_or_default();
        let mut call = self
            .pending
            .iter()
            .position(|call| call.item_id == item_id)
            .map(|index| self.pending.remove(index))
            .unwrap_or_else(|| PendingCall::empty(item_id));
        if let Some(call_id) = item
            .get("call_id")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
        {
            call.call_id = call_id.to_owned();
        }
        if let Some(name) = item
            .get("name")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
        {
            call.name = name.to_owned();
        }
        if let Some(arguments) = item
            .get("arguments")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
        {
            call.arguments = arguments.to_owned();
        }
        self.emit_call(call, on_event);
    }

    fn flush_pending(&mut self, on_event: &mut dyn FnMut(StreamEvent)) {
        for call in std::mem::take(&mut self.pending) {
            self.emit_call(call, on_event);
        }
    }

    fn emit_call(&mut self, call: PendingCall, on_event: &mut dyn FnMut(StreamEvent)) {
        if call.name.is_empty() {
            return;
        }
        let tool_call = ToolCall {
            id: if call.call_id.is_empty() {
                format!("call_{}", self.outcome.tool_calls.len())
            } else {
                call.call_id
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

fn function_call_item(event: &Value) -> Option<&Value> {
    let item = event.get("item")?;
    (item.get("type").and_then(Value::as_str) == Some("function_call")).then_some(item)
}

fn parse_usage(value: &Value) -> TokenUsage {
    let input = value
        .get("input_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let output = value
        .get("output_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cached = value
        .get("input_tokens_details")
        .and_then(|details| details.get("cached_tokens"))
        .and_then(Value::as_u64);
    TokenUsage {
        input,
        output,
        prompt_details: cached.map(|cached| PromptTokenDetails {
            cached,
            cache_write: 0,
        }),
    }
}

fn error_from_value(value: &Value) -> StreamError {
    let error = value
        .get("error")
        .filter(|error| !error.is_null())
        .unwrap_or(value);
    let code = error
        .get("code")
        .and_then(Value::as_str)
        .or_else(|| error.get("type").and_then(Value::as_str));
    let message = error
        .get("message")
        .and_then(Value::as_str)
        .or_else(|| value.get("message").and_then(Value::as_str))
        .unwrap_or_default();
    StreamError::from_provider_error(code, message)
}
