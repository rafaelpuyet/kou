use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tokio::sync::oneshot;

use super::super::chatgpt_history::{history_items, split_turn, tool_answer};
use super::super::chatgpt_rpc::{ChatgptRpc, failure};
use super::super::client::{
    FinishReason, NativeEvent, NativeFailure, NativeToolOutput, NativeToolResult, NativeUsage,
};
use super::super::event_queue::EventQueue;
use super::super::process::cut_in_time;
use super::super::rpc::RpcMessage;
use super::model::{Counts, turn_failure};
use crate::llm::messages::ChatMessage;
use crate::llm::stream::StreamError;
pub(super) struct State {
    pub(super) thread: String,
    pub(super) effort: Option<String>,
    pub(super) turn: Option<String>,
    pub(super) calls: usize,
    pub(super) counts: Option<Counts>,
    pub(super) rpc: Option<Arc<ChatgptRpc>>,
    pub(super) closed: bool,
    pub(super) failed: bool,
    pub(super) muted: bool,
    pub(super) asked: HashMap<String, Value>,
    pub(super) answers: HashMap<String, NativeToolOutput>,
    pub(super) stopping: Option<oneshot::Receiver<()>>,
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
        self.lock().failed = true;
        self.events.push_error(error);
    }

    pub(super) fn finish(&self, reason: FinishReason) {
        let mut state = self.lock();
        let usage = state.counts.map(|counts| NativeUsage {
            input_total: counts.input_tokens,
            input_no_cache: counts
                .input_tokens
                .saturating_sub(counts.cached_input_tokens + counts.cache_write_input_tokens),
            cache_read: counts.cached_input_tokens,
            cache_write: counts.cache_write_input_tokens,
            output_total: counts.output_tokens,
            output_text: Some(
                counts
                    .output_tokens
                    .saturating_sub(counts.reasoning_output_tokens),
            ),
            output_reasoning: Some(counts.reasoning_output_tokens),
        });
        state.calls = 0;
        state.counts = None;
        drop(state);
        self.events.push(NativeEvent::Finish { reason, usage });
    }

    pub(super) fn call_of(&self, item: &Value) {
        let name = item.get("name").and_then(Value::as_str).unwrap_or("");
        let kind = item.get("type").and_then(Value::as_str).unwrap_or("");
        if kind != "function_call" || !self.names.contains(name) {
            return;
        }
        self.lock().calls += 1;
        self.events.push(NativeEvent::ToolCall {
            id: item
                .get("call_id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
            name: name.to_owned(),
            input: item
                .get("arguments")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
        });
    }

    pub(super) fn end_of_call(&self, usage: Option<Counts>) {
        let mut state = self.lock();
        if let Some(usage) = usage {
            match state.counts.as_mut() {
                Some(before) => before.add(usage),
                None => state.counts = Some(usage),
            }
        }
        let calls = state.calls;
        drop(state);
        if calls > 0 {
            self.finish(FinishReason::ToolCalls);
        }
    }

    pub(super) fn settle(&self) {
        let (pairs, rpc) = {
            let mut state = self.lock();
            let mut pairs = Vec::new();
            let call_ids: Vec<String> = state.answers.keys().cloned().collect();
            for call_id in call_ids {
                if let Some(id) = state.asked.remove(&call_id)
                    && let Some(output) = state.answers.remove(&call_id)
                {
                    pairs.push((id, tool_answer(&output)));
                }
            }
            (pairs, state.rpc.clone())
        };
        if let Some(rpc) = rpc {
            for (id, result) in pairs {
                rpc.send(json!({ "id": id, "result": result }));
            }
        }
    }

    pub(super) fn answer(&self, results: Vec<NativeToolResult>) {
        {
            let mut state = self.lock();
            for result in results {
                state.answers.insert(result.id, result.output);
            }
        }
        self.settle();
    }

    pub(super) fn receive(&self, message: RpcMessage) {
        let id = message.id.clone();
        let method = message.method.clone().unwrap_or_default();
        let params = message.params.clone();
        if let Some(id) = id {
            let muted = self.lock().muted;
            if method == "item/tool/call" && !muted {
                let call_id = params
                    .get("callId")
                    .map(|value| match value {
                        Value::String(text) => text.clone(),
                        other => other.to_string(),
                    })
                    .unwrap_or_default();
                self.lock().asked.insert(call_id, id);
                self.settle();
            } else {
                let rpc = self.lock().rpc.clone();
                if let Some(rpc) = rpc {
                    rpc.send(json!({
                        "id": id,
                        "error": { "code": -32601, "message": "Not available here." }
                    }));
                }
            }
            return;
        }
        if method == "turn/started" {
            let mut state = self.lock();
            state.turn = params
                .get("turn")
                .and_then(|turn| turn.get("id"))
                .and_then(Value::as_str)
                .map(str::to_owned);
            state.muted = false;
            return;
        }
        if self.lock().muted {
            return;
        }
        if method.starts_with("raw") {
            let state = self.lock();
            let turn_matches =
                state.turn.as_deref() == params.get("turnId").and_then(Value::as_str);
            if state.turn.is_none() || !turn_matches {
                return;
            }
        }
        match method.as_str() {
            "item/agentMessage/delta" => {
                self.events.write(
                    false,
                    &string_field(&params, "itemId"),
                    &string_field(&params, "delta"),
                );
            }
            "item/reasoning/summaryTextDelta" => {
                let id = format!(
                    "{}:{}",
                    string_field(&params, "itemId"),
                    string_field(&params, "summaryIndex")
                );
                self.events
                    .write(true, &id, &string_field(&params, "delta"));
            }
            "item/reasoning/textDelta" => {
                let id = format!("{}:text", string_field(&params, "itemId"));
                self.events
                    .write(true, &id, &string_field(&params, "delta"));
            }
            "rawResponseItem/completed" => {
                if let Some(item) = params.get("item") {
                    self.call_of(item);
                }
            }
            "rawResponse/completed" => {
                let usage = params
                    .get("usage")
                    .filter(|usage| usage.is_object())
                    .map(Counts::from_value);
                self.end_of_call(usage);
            }
            "turn/completed" => {
                let turn = params.get("turn").cloned().unwrap_or(Value::Null);
                if turn.get("status").and_then(Value::as_str) == Some("completed") {
                    self.finish(FinishReason::Stop);
                } else {
                    self.fail(turn_failure(turn.get("error").unwrap_or(&Value::Null)));
                }
            }
            _ => {}
        }
    }

    pub(super) async fn begin(&self, input: Vec<Value>) {
        let (rpc, thread, effort) = {
            let state = self.lock();
            (
                state.rpc.clone(),
                state.thread.clone(),
                state.effort.clone(),
            )
        };
        let Some(rpc) = rpc else { return };
        let mut params = json!({
            "threadId": thread,
            "input": input,
            "summary": "auto"
        });
        if let Some(effort) = effort
            && let Some(object) = params.as_object_mut()
        {
            object.insert("effort".to_owned(), Value::String(effort));
        }
        if let Err(error) = rpc.call("turn/start", params).await {
            self.fail(error);
        }
    }

    pub(super) fn resume(
        self: &Arc<Self>,
        messages: Vec<ChatMessage>,
        results: Vec<NativeToolResult>,
    ) -> bool {
        {
            let state = self.lock();
            if state.closed || state.failed {
                return false;
            }
        }
        let delta: Vec<Value> = messages
            .iter()
            .flat_map(|message| {
                history_items(std::slice::from_ref(message))
                    .into_iter()
                    .flat_map(|item| split_turn(vec![item]).1)
            })
            .collect();
        let shared = self.clone();
        tokio::spawn(async move {
            if results.is_empty() {
                let stopping = shared.lock().stopping.take();
                if let Some(receiver) = stopping
                    && let Err(error) = cut_in_time(async move {
                        let _ = receiver.await;
                    })
                    .await
                {
                    shared.fail(failure(NativeFailure::Failed, error));
                    return;
                }
                shared.begin(delta).await;
                return;
            }
            let (rpc, thread, turn) = {
                let state = shared.lock();
                (state.rpc.clone(), state.thread.clone(), state.turn.clone())
            };
            let Some(rpc) = rpc else { return };
            let params = json!({
                "threadId": thread,
                "expectedTurnId": turn.map(Value::String).unwrap_or(Value::Null),
                "input": delta
            });
            match rpc.call("turn/steer", params).await {
                Ok(_) => shared.answer(results),
                Err(error) => shared.fail(error),
            }
        });
        true
    }

    pub(super) fn interrupt(&self) -> bool {
        let mut state = self.lock();
        if state.closed || state.failed || state.turn.is_none() || state.rpc.is_none() {
            return false;
        }
        state.muted = true;
        state.calls = 0;
        state.counts = None;
        state.asked.clear();
        state.answers.clear();
        self.events.drop_events();
        let (sender, receiver) = oneshot::channel();
        state.stopping = Some(receiver);
        let rpc = state.rpc.clone().expect("rpc");
        let thread = state.thread.clone();
        let turn = state.turn.clone().unwrap_or_default();
        drop(state);
        tokio::spawn(async move {
            let _ = rpc
                .call(
                    "turn/interrupt",
                    json!({ "threadId": thread, "turnId": turn }),
                )
                .await;
            let _ = sender.send(());
        });
        true
    }

    pub(super) fn close(&self) {
        let rpc = {
            let mut state = self.lock();
            if state.closed {
                return;
            }
            state.closed = true;
            state.rpc.clone()
        };
        if let Some(rpc) = rpc {
            rpc.close();
        }
        self.events.close();
    }
}

pub(super) fn string_field(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_default()
}
