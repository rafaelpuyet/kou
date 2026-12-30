use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tokio::sync::{Notify, watch};

use super::super::client::{
    FinishReason, NativeClientId, NativeEvent, NativeFailure, NativeToolResult, native_error,
    random_uuid,
};
use super::super::event_queue::EventQueue;
use super::super::rpc::RpcMessage;
use super::super::tool_server::ToolServer;
use super::model::{INERT, OWN_TOOL, Tokens, failure_in, usage_between};
use super::program::AntigravityProgram;
use crate::llm::stream::StreamError;
pub(super) struct Commands {
    pub(super) value: Mutex<Option<Vec<String>>>,
    pub(super) notify: Notify,
}

impl Commands {
    pub(super) fn new() -> Arc<Self> {
        Arc::new(Commands {
            value: Mutex::new(None),
            notify: Notify::new(),
        })
    }

    pub(super) fn ready(&self, commands: Vec<String>) {
        if let Ok(mut guard) = self.value.lock() {
            *guard = Some(commands);
        }
        self.notify.notify_waiters();
    }

    pub(super) async fn wait(&self) -> Vec<String> {
        loop {
            let notified = self.notify.notified();
            if let Some(commands) = self.value.lock().ok().and_then(|mut guard| guard.take()) {
                return commands;
            }
            notified.await;
        }
    }
}
pub(super) struct Replay {
    pub(super) said: String,
    pub(super) calls: Vec<String>,
}

pub(super) struct State {
    pub(super) program: Option<Arc<AntigravityProgram>>,
    pub(super) server: Option<Arc<ToolServer>>,
    pub(super) seen: Tokens,
    pub(super) reported: Tokens,
    pub(super) commands: Arc<Commands>,
    pub(super) replay: Option<Replay>,
    pub(super) closed: bool,
    pub(super) stopped: bool,
    pub(super) session_id: String,
    pub(super) asking: Option<watch::Receiver<bool>>,
    pub(super) asked: u64,
    pub(super) muted: bool,
    pub(super) notice: String,
}

pub(super) struct Shared {
    pub(super) state: Mutex<State>,
    pub(super) events: Arc<EventQueue>,
}

impl Shared {
    pub(super) fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub(super) fn new_commands(&self) -> Arc<Commands> {
        let commands = Commands::new();
        self.lock().commands = commands.clone();
        commands
    }

    pub(super) fn fail(&self, error: StreamError) {
        if self.lock().stopped {
            return;
        }
        self.events.push_error(error);
        self.stop();
    }

    pub(super) fn stop(&self) {
        let (program, server) = {
            let mut state = self.lock();
            if state.stopped {
                return;
            }
            state.stopped = true;
            (state.program.clone(), state.server.clone())
        };
        if let Some(program) = program {
            program.rpc.close();
        }
        if let Some(server) = server {
            server.close();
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
        let notice = self.lock().notice.clone();
        if !notice.is_empty() {
            self.fail(native_error(
                NativeClientId::Antigravity,
                NativeFailure::Failed,
                "Antigravity could not answer.",
            ));
            return;
        }
        let usage = {
            let mut state = self.lock();
            let added = state.seen != state.reported;
            let usage = added.then(|| usage_between(&state.reported, &state.seen));
            state.reported = state.seen.clone();
            usage
        };
        self.events.push(NativeEvent::Finish { reason, usage });
    }

    pub(super) fn answer(&self, results: Vec<NativeToolResult>) {
        if let Some(server) = self.lock().server.clone() {
            server.answer(results);
        }
    }

    pub(super) fn called(&self, names: &[String], name: &str, input: &Value) -> Option<String> {
        {
            let state = self.lock();
            if state.closed || state.muted || !names.contains(&name.to_owned()) {
                return None;
            }
        }
        let id = format!("call_{}", random_uuid());
        self.events.push(NativeEvent::ToolCall {
            id: id.clone(),
            name: name.to_owned(),
            input: input.to_string(),
        });
        self.finish(FinishReason::ToolCalls);
        Some(id)
    }

    pub(super) fn receive(&self, message: RpcMessage) {
        let params = message.params.clone();
        if let Some(id) = message.id.clone() {
            let name = params
                .get("toolCall")
                .and_then(|call| call.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let rpc = self.lock().program.clone();
            if let Some(program) = rpc {
                if message.method.as_deref() == Some("session/request_permission") {
                    let option = if name.starts_with(OWN_TOOL) {
                        "allow"
                    } else {
                        "deny"
                    };
                    program.rpc.send(json!({
                        "id": id,
                        "result": { "outcome": { "outcome": "selected", "optionId": option } }
                    }));
                } else {
                    program.rpc.send(json!({
                        "id": id,
                        "error": { "code": -32601, "message": "Not available here." }
                    }));
                }
            }
            return;
        }
        if message.method.as_deref() == Some("session/update")
            && let Some(update) = params.get("update")
        {
            self.update(update);
        }
    }

    pub(super) fn update(&self, update: &Value) {
        let kind = update
            .get("sessionUpdate")
            .and_then(Value::as_str)
            .unwrap_or("");
        {
            let mut state = self.lock();
            if let Some(replay) = state.replay.as_mut()
                && (kind.ends_with("_chunk") || kind.starts_with("tool_call"))
            {
                if kind == "user_message_chunk" || kind == "agent_message_chunk" {
                    replay.said.push_str(
                        update
                            .get("content")
                            .and_then(|content| content.get("text"))
                            .and_then(Value::as_str)
                            .unwrap_or(""),
                    );
                } else if kind == "tool_call" {
                    replay.calls.push(
                        update
                            .get("toolCallId")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_owned(),
                    );
                }
                return;
            }
            if state.muted && (kind.ends_with("_chunk") || kind == "usage_update") {
                return;
            }
        }
        match kind {
            "agent_message_chunk" | "agent_thought_chunk" => {
                let text = update
                    .get("content")
                    .and_then(|content| content.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                if kind == "agent_message_chunk"
                    && let Some(error) = failure_in(&text)
                {
                    self.fail(error);
                    return;
                }
                if kind == "agent_message_chunk" {
                    let mut state = self.lock();
                    if state.seen == state.reported
                        && (!state.notice.is_empty() || text.trim_start().starts_with('⚠'))
                    {
                        state.notice.push_str(&text);
                        return;
                    }
                }
                let id = update
                    .get("messageId")
                    .map(|id| match id {
                        Value::String(text) => text.clone(),
                        other => other.to_string(),
                    })
                    .unwrap_or_default();
                self.events.write(kind == "agent_thought_chunk", &id, &text);
            }
            "usage_update" => {
                let seen = update
                    .get("_meta")
                    .and_then(|meta| meta.get("antigravity"))
                    .and_then(|meta| meta.get("turnUsage"))
                    .filter(|usage| usage.is_object())
                    .map(Tokens::from_value);
                let notice = {
                    let mut state = self.lock();
                    if let Some(seen) = seen {
                        state.seen = seen;
                    }
                    if !state.notice.is_empty() && state.seen != state.reported {
                        Some(std::mem::take(&mut state.notice))
                    } else {
                        None
                    }
                };
                if let Some(notice) = notice {
                    self.events.write(false, "notice", &notice);
                }
            }
            "available_commands_update" => {
                let commands = self.lock().commands.clone();
                let names = update
                    .get("availableCommands")
                    .and_then(Value::as_array)
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(|item| item.get("name").and_then(Value::as_str))
                            .map(str::to_owned)
                            .collect()
                    })
                    .unwrap_or_default();
                commands.ready(names);
            }
            "tool_call" | "tool_call_update" => {
                let name = update.get("name").and_then(Value::as_str).unwrap_or("");
                let failed = update.get("status").and_then(Value::as_str) == Some("failed");
                if !name.starts_with(OWN_TOOL) && !INERT.contains(&name) && !failed {
                    self.fail(native_error(
                        NativeClientId::Antigravity,
                        NativeFailure::Missing,
                        "Antigravity tried to use a tool that is not Kou's.",
                    ));
                }
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests;
