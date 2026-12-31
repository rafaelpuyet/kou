use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};

use super::super::client::{
    FinishReason, NativeEvent, NativeFailure, NativeToolResult, NativeUsage, random_uuid,
};
use super::super::event_queue::EventQueue;
use super::super::grok_home::{OWN_TOOL, USE_TOOL};
use super::super::rpc::RpcMessage;
use super::super::tool_server::ToolServer;
use super::model::{
    Call, HARMLESS, LEVELS, TOGETHER_MS, Tokens, Written, failure, failure_for, status_in, usage_of,
};
use super::program::GrokProgram;
use crate::llm::stream::StreamError;

pub(super) struct State {
    pub(super) program: Option<Arc<GrokProgram>>,
    pub(super) server: Option<Arc<ToolServer>>,
    pub(super) session_id: Option<String>,
    pub(super) written: BTreeMap<String, Written>,
    pub(super) asked: Vec<Call>,
    pub(super) spent: Vec<Tokens>,
    pub(super) closed: bool,
    pub(super) stopped: bool,
    pub(super) late_generation: u64,
}

pub(super) struct Shared {
    pub(super) state: Mutex<State>,
    pub(super) events: Arc<EventQueue>,
    pub(super) names: BTreeSet<String>,
}

impl Shared {
    pub(super) fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub(super) fn fail(&self, error: StreamError) {
        if self.lock().stopped {
            return;
        }
        self.events.push_error(error);
        self.stop();
    }

    pub(super) fn stop(&self) {
        let (program, server, session_id) = {
            let mut state = self.lock();
            if state.stopped {
                return;
            }
            state.stopped = true;
            state.late_generation += 1;
            (
                state.program.clone(),
                state.server.clone(),
                state.session_id.clone(),
            )
        };
        if let Some(program) = &program {
            program.rpc.close();
        }
        if let Some(server) = server {
            server.close();
        }
        if let (Some(program), Some(session_id)) = (program, session_id) {
            program.home.remove(&session_id);
        }
    }

    pub(super) fn close(&self) {
        {
            let mut state = self.lock();
            if state.closed {
                return;
            }
            state.closed = true;
        }
        self.stop();
        self.events.close();
    }

    pub(super) fn finish(&self, reason: FinishReason) {
        let usage = {
            let mut state = self.lock();
            let spent = std::mem::take(&mut state.spent);
            (!spent.is_empty()).then(|| usage_of(&spent))
        };
        self.events.push(NativeEvent::Finish { reason, usage });
    }

    pub(super) fn answer(&self, results: Vec<NativeToolResult>) {
        if let Some(server) = self.lock().server.clone() {
            server.answer(results);
        }
    }

    pub(super) fn called(self: &Arc<Self>, name: &str, input: &Value) -> Option<String> {
        let id = {
            let mut state = self.lock();
            if state.closed || !self.names.contains(name) {
                return None;
            }
            let free = state
                .asked
                .iter()
                .position(|call| !call.taken && call.name == name && call.input == *input);
            let free = free.or_else(|| {
                state
                    .asked
                    .iter()
                    .position(|call| !call.taken && call.name == name)
            });
            let id = match free {
                Some(index) => {
                    state.asked[index].taken = true;
                    state.asked[index].id.clone()
                }
                None => {
                    let id = format!("call_{}", random_uuid());
                    state.asked.push(Call {
                        id: id.clone(),
                        name: name.to_owned(),
                        input: input.clone(),
                        taken: true,
                    });
                    state.late_generation += 1;
                    let generation = state.late_generation;
                    self.events.push(NativeEvent::ToolCall {
                        id: id.clone(),
                        name: name.to_owned(),
                        input: input.to_string(),
                    });
                    let shared = self.clone();
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(TOGETHER_MS)).await;
                        let should_finish = {
                            let state = shared.lock();
                            state.late_generation == generation && !state.closed && !state.stopped
                        };
                        if should_finish {
                            shared.finish(FinishReason::ToolCalls);
                        }
                    });
                    id
                }
            };
            if let Some(call) = state.asked.iter_mut().find(|call| call.id == id) {
                call.taken = true;
            }
            id
        };
        Some(id)
    }

    pub(super) fn receive(&self, message: RpcMessage) {
        let params = message.params.clone();
        if let Some(id) = message.id.clone() {
            let tool_call = params.get("toolCall").cloned().unwrap_or(Value::Null);
            let raw_name = tool_call
                .get("rawInput")
                .and_then(|input| input.get("tool_name"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let meta_name = tool_call
                .get("_meta")
                .and_then(|meta| meta.get("x.ai/tool"))
                .and_then(|tool| tool.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let own = meta_name == USE_TOOL && raw_name.starts_with(OWN_TOOL);
            let target = if own { "allow_once" } else { "reject_once" };
            let chosen = params
                .get("options")
                .and_then(Value::as_array)
                .and_then(|options| {
                    options
                        .iter()
                        .find(|option| option.get("kind").and_then(Value::as_str) == Some(target))
                        .and_then(|option| option.get("optionId"))
                        .cloned()
                });
            let program = self.lock().program.clone();
            if let Some(program) = program {
                if message.method.as_deref() == Some("session/request_permission") {
                    let result = match chosen {
                        Some(option) => json!({
                            "outcome": { "outcome": "selected", "optionId": option }
                        }),
                        None => json!({ "outcome": { "outcome": "cancelled" } }),
                    };
                    program.rpc.send(json!({ "id": id, "result": result }));
                } else {
                    program.rpc.send(json!({
                        "id": id,
                        "error": { "code": -32601, "message": "Not available here." }
                    }));
                }
            }
            return;
        }
        if let Some(update) = params.get("update") {
            self.update(update);
        }
    }

    pub(super) fn update(&self, update: &Value) {
        let kind = update
            .get("sessionUpdate")
            .and_then(Value::as_str)
            .unwrap_or("");
        match kind {
            "agent_message_chunk" | "agent_thought_chunk" => {
                let text = update
                    .get("content")
                    .and_then(|content| content.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let id = self.lock().spent.len().to_string();
                self.events.write(kind == "agent_thought_chunk", &id, text);
            }
            "tool_call_delta_chunk" => {
                let place = update.get("tool_index").cloned().unwrap_or(Value::Null);
                let key = place.to_string();
                let id = update
                    .get("tool_call_id")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let name = update.get("name").and_then(Value::as_str).unwrap_or("");
                let delta = update
                    .get("arguments_delta")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let mut state = self.lock();
                let entry = state.written.entry(key).or_insert_with(|| Written {
                    id: String::new(),
                    name: String::new(),
                    input: String::new(),
                });
                if entry.id.is_empty() {
                    entry.id = id.to_owned();
                }
                if entry.name.is_empty() {
                    entry.name = name.to_owned();
                }
                entry.input.push_str(delta);
            }
            "response_completed" => {
                let tokens = update
                    .get("usage")
                    .filter(|usage| usage.is_object())
                    .map(Tokens::from_value)
                    .unwrap_or_default();
                self.lock().spent.push(tokens);
                self.settle();
            }
            "retry_state" => {
                if update.get("type").and_then(Value::as_str) == Some("retrying") {
                    let reason = update
                        .get("reason")
                        .map(|reason| match reason {
                            Value::String(text) => text.clone(),
                            other => other.to_string(),
                        })
                        .unwrap_or_default();
                    let status = status_in(&reason);
                    self.fail(failure_for(if status == 0 { 503 } else { status }));
                }
            }
            "tool_call" => {
                let meta_name = update
                    .get("_meta")
                    .and_then(|meta| meta.get("x.ai/tool"))
                    .and_then(|tool| tool.get("name"))
                    .and_then(Value::as_str);
                let title = update.get("title").and_then(Value::as_str).unwrap_or("");
                let tool = meta_name.unwrap_or(title);
                if !HARMLESS.contains(&tool) {
                    self.fail(failure(
                        NativeFailure::Missing,
                        "Grok tried to use a tool that is not Kou's.",
                    ));
                }
            }
            _ => {}
        }
    }

    /// Every call of the step is known here, before the client starts the first.
    pub(super) fn settle(&self) {
        let calls: Vec<Call> = {
            let mut state = self.lock();
            let written: Vec<Written> = std::mem::take(&mut state.written).into_values().collect();
            let mut calls = Vec::new();
            for item in written {
                let Ok(parsed) = serde_json::from_str::<Value>(&item.input) else {
                    continue;
                };
                let tool_name = parsed
                    .get("tool_name")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let own = tool_name.strip_prefix(OWN_TOOL).unwrap_or("");
                if item.name == USE_TOOL && !own.is_empty() && self.names.contains(own) {
                    calls.push(Call {
                        id: item.id,
                        name: own.to_owned(),
                        input: parsed
                            .get("tool_input")
                            .cloned()
                            .unwrap_or_else(|| json!({})),
                        taken: false,
                    });
                }
            }
            state.asked = calls.clone();
            calls
        };
        if calls.is_empty() {
            return;
        }
        for call in &calls {
            self.events.push(NativeEvent::ToolCall {
                id: call.id.clone(),
                name: call.name.clone(),
                input: call.input.to_string(),
            });
        }
        self.finish(FinishReason::ToolCalls);
    }
}

#[allow(dead_code)]
fn _usage(_: &Tokens, _: &[Tokens]) -> Option<NativeUsage> {
    LEVELS.first().map(|_| usage_of(&[]))
}
