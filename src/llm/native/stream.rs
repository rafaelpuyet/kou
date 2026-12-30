//! Presents an official client as one more model of the Rust loop, so the harness keeps ruling the turn.
use std::sync::{Arc, Mutex};
use std::time::Instant;

use futures_util::StreamExt;
use kou_protocol::TurnErrorCode;

use super::access::{client_disabled, register_live};
use super::client::{
    FinishReason, NativeClientId, NativeEvent, NativeFailure, NativeRequest, NativeSession,
    NativeToolOutput, NativeToolResult, native_error,
};
use super::parked::{
    Held, Said, park, place_of, resume_parked, store_waiting, take_waiting_results,
    take_waiting_summary,
};
use crate::llm::messages::{ChatMessage, ModelRequest, ToolCall, ToolDefinition, ToolFunction};
use crate::llm::providers::ResolvedProvider;
use crate::llm::stream::{StreamError, StreamEvent, StreamOutcome};

const MAX_REFUSED_ROUNDS: usize = 3;
const NO_TOOL_NOW: &str = "No tool can be used now. Answer in text.";

struct CutState {
    session: Arc<dyn NativeSession>,
    place: Option<String>,
    last: bool,
    prompt: Vec<ChatMessage>,
    tools: Vec<ToolDefinition>,
    said: Arc<Mutex<Said>>,
    client: NativeClientId,
    model: String,
    system: String,
}

struct CloseGuard {
    session: Option<Arc<dyn NativeSession>>,
    cut: Option<CutState>,
}

impl Drop for CloseGuard {
    fn drop(&mut self) {
        let Some(session) = self.session.take() else {
            return;
        };
        if let Some(cut) = self.cut.take() {
            let superseded = crate::tools::current_run_scope()
                .and_then(|scope| scope.cancel)
                .is_some_and(|cancel| cancel.is_superseded());
            let chat = cut
                .place
                .as_deref()
                .is_some_and(|place| place.starts_with("chat:"));
            if superseded
                && !cut.last
                && chat
                && cut.session.can_resume()
                && cut.session.interrupt()
            {
                let mut said = cut
                    .said
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .clone();
                // Calls seen before the cut were not delivered: the client keeps no result for them.
                said.calls.clear();
                let held = Held {
                    session: cut.session.clone(),
                    prompt: cut.prompt,
                    tools: cut.tools,
                    said,
                    cut: true,
                    client: cut.client,
                    model: cut.model,
                    system: cut.system,
                    session_key: crate::llm::relay_session::current_provider_session_key(),
                    at: Instant::now(),
                };
                if park(cut.place, held) {
                    return;
                }
            }
        }
        session.close();
    }
}

fn end_error(message: &str) -> StreamError {
    StreamError::fatal(TurnErrorCode::Unknown, message)
}

fn finish_outcome(
    mut outcome: StreamOutcome,
    reason: FinishReason,
    usage: Option<super::client::NativeUsage>,
    on_event: &mut (dyn FnMut(StreamEvent) + Send),
) -> StreamOutcome {
    let had_usage = usage.is_some();
    let tokens = usage.map(|usage| usage.to_token_usage());
    outcome.usage = tokens.unwrap_or_default();
    if let Some(tokens) = tokens {
        on_event(StreamEvent::Usage(tokens));
    }
    outcome.finish_reason = Some(reason.as_str().to_owned());
    outcome.same_answer = reason == FinishReason::ToolCalls && !had_usage;
    outcome
}

/// Runs one model call through an official client, reusing its open client when the conversation
/// is exactly the same one and it only grew.
pub async fn stream_native(
    provider: &ResolvedProvider,
    request: &ModelRequest,
    on_event: &mut (dyn FnMut(StreamEvent) + Send),
) -> Result<StreamOutcome, StreamError> {
    let client_id = NativeClientId::parse(&provider.name)
        .ok_or_else(|| end_error(&format!("unknown official client '{}'", provider.name)))?;
    let Some(client) = super::registry::official_client(provider.name.as_str()) else {
        return Err(end_error(&format!(
            "official client '{}' is not available",
            provider.name
        )));
    };
    if let Some(refused) = client_disabled(client.as_ref()) {
        return Err(native_error(client_id, NativeFailure::NotAllowed, refused));
    }
    let system = request
        .messages
        .iter()
        .filter_map(|message| match message {
            ChatMessage::System { content } => Some(content.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n\n");
    let messages: Vec<ChatMessage> = request
        .messages
        .iter()
        .filter(|message| !matches!(message, ChatMessage::System { .. }))
        .cloned()
        .collect();
    let declared = request.tools.clone().unwrap_or_default();
    let last = request.tool_choice.as_deref() == Some("none");
    let tools = if last { Vec::new() } else { declared.clone() };
    let reasoning = request.reasoning_effort.clone();
    let model = provider.model_id.clone();
    let place = if declared.is_empty() {
        None
    } else {
        place_of(client_id, &model, &system, &declared, reasoning.as_deref())
    };

    let mut session: Option<Arc<dyn NativeSession>> = None;
    if !last {
        session = take_waiting_results(
            place.as_deref(),
            client_id,
            &model,
            &system,
            &messages,
            &tools,
        );
    }
    if session.is_none() {
        let resumed = match &place {
            None => None,
            Some(place_key) if last => take_waiting_summary(place_key, &messages)
                .or_else(|| resume_parked(place.clone(), &messages, last)),
            Some(_) => resume_parked(place.clone(), &messages, last),
        };
        let chosen = match resumed {
            Some(session) => session,
            None => {
                let started = client.start(NativeRequest {
                    model: model.clone(),
                    system: system.clone(),
                    messages: messages.clone(),
                    tools: tools.clone(),
                    reasoning: reasoning.clone(),
                });
                register_live(client_id, started)
            }
        };
        session = Some(chosen);
    }
    let session = session.expect("session");
    let said = Arc::new(Mutex::new(Said::default()));
    let mut guard = CloseGuard {
        session: Some(session.clone()),
        cut: Some(CutState {
            session: session.clone(),
            place: place.clone(),
            last,
            prompt: messages.clone(),
            tools: tools.clone(),
            said: said.clone(),
            client: client_id,
            model: model.clone(),
            system: system.clone(),
        }),
    };
    let mut outcome = StreamOutcome::default();

    if last {
        for _ in 0..MAX_REFUSED_ROUNDS {
            let mut refused: Vec<NativeToolResult> = Vec::new();
            let mut finished: Option<(FinishReason, Option<super::client::NativeUsage>)> = None;
            let mut stream = session.read();
            while let Some(item) = stream.next().await {
                match item {
                    Err(error) => return Err(error),
                    Ok(NativeEvent::Text(delta)) => {
                        outcome.text.push_str(&delta);
                        on_event(StreamEvent::Text(delta));
                    }
                    Ok(NativeEvent::Reasoning(delta)) => {
                        outcome.reasoning.push_str(&delta);
                        on_event(StreamEvent::Reasoning(delta));
                    }
                    Ok(NativeEvent::ToolCall { id, .. }) => {
                        refused.push(NativeToolResult {
                            id,
                            output: NativeToolOutput::ErrorText(NO_TOOL_NOW.to_owned()),
                        });
                    }
                    Ok(NativeEvent::Finish { reason, usage }) => {
                        if reason != FinishReason::ToolCalls {
                            finished = Some((reason, usage));
                        }
                        break;
                    }
                }
            }
            if let Some((reason, usage)) = finished {
                let outcome = finish_outcome(outcome, reason, usage, on_event);
                session.close();
                guard.session = None;
                guard.cut = None;
                return Ok(outcome);
            }
            if refused.is_empty() {
                return Err(end_error("the client ended without finishing its answer"));
            }
            session.answer(refused);
        }
        return Err(end_error("the client ended without finishing its answer"));
    }

    let mut stream = session.read();
    while let Some(item) = stream.next().await {
        match item {
            Err(error) => return Err(error),
            Ok(NativeEvent::Text(delta)) => {
                outcome.text.push_str(&delta);
                said.lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .text
                    .push_str(&delta);
                on_event(StreamEvent::Text(delta));
            }
            Ok(NativeEvent::Reasoning(delta)) => {
                outcome.reasoning.push_str(&delta);
                on_event(StreamEvent::Reasoning(delta));
            }
            Ok(NativeEvent::ToolCall { id, name, input }) => {
                let call = ToolCall {
                    id,
                    kind: "function".to_owned(),
                    function: ToolFunction {
                        name,
                        arguments: input,
                    },
                };
                outcome.tool_calls.push(call.clone());
                said.lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .calls
                    .push(call.clone());
                on_event(StreamEvent::ToolCall(call));
            }
            Ok(NativeEvent::Finish { reason, usage }) => {
                let outcome = finish_outcome(outcome, reason, usage, on_event);
                let said = said
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .clone();
                let held = Held {
                    session: session.clone(),
                    prompt: messages.clone(),
                    tools: tools.clone(),
                    said,
                    cut: false,
                    client: client_id,
                    model: model.clone(),
                    system: system.clone(),
                    session_key: crate::llm::relay_session::current_provider_session_key(),
                    at: Instant::now(),
                };
                match reason {
                    FinishReason::ToolCalls => {
                        store_waiting(place.clone(), held);
                        guard.session = None;
                    }
                    FinishReason::Stop => {
                        if park(place.clone(), held) {
                            guard.session = None;
                        } else {
                            session.close();
                            guard.session = None;
                        }
                    }
                    _ => {
                        session.close();
                        guard.session = None;
                    }
                }
                guard.cut = None;
                return Ok(outcome);
            }
        }
    }
    Err(end_error("the client ended without finishing its answer"))
}
