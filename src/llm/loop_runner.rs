//! The turn loop: model round, tool calls through the gate, tool results back into the
//! transcript, until the model answers without calling tools or the step budget runs out.
use std::sync::Arc;

use serde_json::Value;

use super::compaction::compact_transcript;
use super::fallback::reasoning_effort;
use super::messages::{ChatMessage, ModelRequest, TokenUsage, ToolCall};
use super::providers::ResolvedProvider;
use super::request_size::{
    MAX_MEDIA_BYTES, fit_media_messages, media_sizes_of, refused_for_size, retry_limit,
};
use super::stream::{StreamError, StreamEvent, StreamOutcome, Transport, stream_chat};
use crate::tools::{Approver, Policy, ToolRegistry};

use super::loop_bounds::resolve_loop_timeouts;
pub use super::loop_bounds::{
    CONTINUATION_NUDGE, EMPTY_TOOL_RESPONSE_NUDGE, MAX_ITERATIONS_DEFAULT,
    MAX_ITERATIONS_SUMMARY_REQUEST, resolve_max_iterations,
};

#[derive(Debug, Clone, PartialEq)]
pub enum TurnEvent {
    /// A piece of the answer as it streams.
    Text(String),
    /// What the model is doing between steps.
    Phase(TurnPhase),
    /// A tool call finished; `ok` says whether it produced a result or an error.
    ToolFinished {
        name: String,
        ok: bool,
    },
    Usage(TokenUsage),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TurnPhase {
    Thinking,
    Tool,
    Delivering,
}

impl TurnPhase {
    pub fn as_str(self) -> &'static str {
        match self {
            TurnPhase::Thinking => "thinking",
            TurnPhase::Tool => "tool",
            TurnPhase::Delivering => "delivering",
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct TurnOutcome {
    /// The final text when the model answered without tools.
    pub final_text: String,
    pub messages: Vec<ChatMessage>,
    pub usage: TokenUsage,
    pub rounds: usize,
    /// Set when the cap stopped the turn before the model answered on its own.
    pub stopped_by_cap: bool,
}

#[derive(Debug)]
pub struct TurnError {
    pub error: StreamError,
    pub messages: Vec<ChatMessage>,
    pub usage: TokenUsage,
    pub rounds: usize,
    pub profile_failure: bool,
}

/// Follows a run that has to survive a restart: it sees every request and tool call as they
/// happen, and can close the run once its result is out.
pub trait RunJournal: Send + Sync {
    fn request(&self, messages: &[ChatMessage]);
    fn tool_started(&self, call: &ToolCall);
    fn tool_finished(&self, call: &ToolCall, result: &ChatMessage);
    fn finished(&self) -> bool;
}

/// What a turn needs from the running installation. Cheap to copy; the event sink travels with
/// each call so it never aliases the turn itself.
pub struct TurnContext<'a, T: Transport> {
    pub transport: &'a T,
    pub provider: &'a ResolvedProvider,
    pub registry: Option<&'a ToolRegistry>,
    pub policy: &'a Policy,
    pub approver: Option<&'a dyn Approver>,
    pub max_iterations: usize,
    pub context_window: Option<u64>,
    pub journal: Option<&'a dyn RunJournal>,
}

impl<T: Transport> Clone for TurnContext<'_, T> {
    fn clone(&self) -> Self {
        *self
    }
}

impl<T: Transport> Copy for TurnContext<'_, T> {}

/// Runs one turn over an existing conversation. The returned transcript includes the system
/// message and every tool exchange, so the caller can persist it.
pub async fn run_turn<T: Transport>(
    ctx: TurnContext<'_, T>,
    system: Option<&str>,
    messages: Vec<ChatMessage>,
    on_event: &mut (dyn FnMut(&TurnEvent) + Send),
) -> Result<TurnOutcome, TurnError> {
    run_turn_with_effort(ctx, system, messages, None, on_event).await
}

pub async fn run_turn_with_effort<T: Transport>(
    ctx: TurnContext<'_, T>,
    system: Option<&str>,
    messages: Vec<ChatMessage>,
    effort: Option<&str>,
    on_event: &mut (dyn FnMut(&TurnEvent) + Send),
) -> Result<TurnOutcome, TurnError> {
    run_turn_with_limits(ctx, system, messages, effort, None, on_event).await
}

pub async fn run_turn_with_tokens<T: Transport>(
    ctx: TurnContext<'_, T>,
    system: Option<&str>,
    messages: Vec<ChatMessage>,
    effort: Option<&str>,
    max_tokens: u32,
    on_event: &mut (dyn FnMut(&TurnEvent) + Send),
) -> Result<TurnOutcome, TurnError> {
    run_turn_with_limits(ctx, system, messages, effort, Some(max_tokens), on_event).await
}

async fn run_turn_with_limits<T: Transport>(
    ctx: TurnContext<'_, T>,
    system: Option<&str>,
    messages: Vec<ChatMessage>,
    effort: Option<&str>,
    max_tokens: Option<u32>,
    on_event: &mut (dyn FnMut(&TurnEvent) + Send),
) -> Result<TurnOutcome, TurnError> {
    let mut transcript: Vec<ChatMessage> = Vec::new();
    if let Some(system) = system {
        transcript.push(ChatMessage::system(system));
    }
    transcript.extend(messages);

    let mut media_limit = MAX_MEDIA_BYTES;
    let mut usage = TokenUsage::default();
    let mut rounds = 0usize;
    let tools = ctx
        .registry
        .map(|registry| registry.definitions(None))
        .filter(|tools| !tools.is_empty());
    let effort = effort.and_then(reasoning_effort);

    loop {
        rounds += 1;
        on_event(&TurnEvent::Phase(TurnPhase::Thinking));
        let mut request = ModelRequest {
            tools: tools.clone(),
            max_tokens,
            ..ModelRequest::new(ctx.provider.model_id.clone(), transcript.clone())
        };
        request.reasoning_effort = effort.map(str::to_owned);
        let outcome = match call_model(ctx, &request, &mut media_limit, &mut |event| {
            if let StreamEvent::Text(text) = event {
                on_event(&TurnEvent::Text(text));
            }
        })
        .await
        {
            Ok(outcome) => outcome,
            Err(error) => {
                return Err(turn_error(error, transcript, usage, rounds));
            }
        };
        usage.input += outcome.usage.input;
        usage.output += outcome.usage.output;
        on_event(&TurnEvent::Usage(outcome.usage));

        if outcome.tool_calls.is_empty() {
            transcript.push(ChatMessage::Assistant {
                content: Some(outcome.text.clone()),
                tool_calls: None,
                reasoning_content: (!outcome.reasoning.is_empty()).then_some(outcome.reasoning),
            });
            return Ok(TurnOutcome {
                final_text: outcome.text,
                messages: transcript,
                usage,
                rounds,
                stopped_by_cap: false,
            });
        }

        let definitions = ctx
            .registry
            .map(|registry| registry.definitions(None))
            .unwrap_or_default();
        let mut tool_calls = outcome.tool_calls.clone();
        for call in &mut tool_calls {
            if call.function.arguments.trim().is_empty() {
                continue;
            }
            let Ok(value) = serde_json::from_str::<Value>(&call.function.arguments) else {
                continue;
            };
            let Some(definition) = definitions
                .iter()
                .find(|tool| tool.function.name == call.function.name)
            else {
                continue;
            };
            if let Ok(normalized) = crate::tools::schema_check::normalize_call(
                &call.function.name,
                &definition.function.parameters,
                &value,
            ) && let Ok(text) = serde_json::to_string(&normalized)
            {
                call.function.arguments = text;
            }
        }
        transcript.push(ChatMessage::Assistant {
            content: (!outcome.text.is_empty()).then_some(outcome.text.clone()),
            tool_calls: Some(tool_calls.clone()),
            reasoning_content: (!outcome.reasoning.is_empty()).then_some(outcome.reasoning),
        });

        on_event(&TurnEvent::Phase(TurnPhase::Tool));
        for call in &tool_calls {
            if let Some(journal) = ctx.journal {
                journal.tool_started(call);
            }
            let result = run_tool(ctx, call).await;
            let ok = result.is_ok();
            on_event(&TurnEvent::ToolFinished {
                name: call.function.name.clone(),
                ok,
            });
            let message = match result {
                Ok(output) => {
                    let model_output =
                        crate::tools::media::model_output_from_content(&output.content);
                    match model_output {
                        crate::llm::tool_output::ToolResultOutput::Content { ref value } => {
                            let summary = value
                                .iter()
                                .map(|part| match part {
                                    crate::llm::messages::ContentPart::Text { text } => {
                                        text.clone()
                                    }
                                    crate::llm::messages::ContentPart::File { .. } => {
                                        "[media-ref]".to_owned()
                                    }
                                    _ => "[image]".to_owned(),
                                })
                                .collect::<Vec<_>>()
                                .join(" ");
                            ChatMessage::ToolResult {
                                content: summary,
                                tool_call_id: call.id.clone(),
                                tool_name: Some(call.function.name.clone()),
                                output: model_output,
                            }
                        }
                        _ => ChatMessage::tool_result(call, output.content),
                    }
                }
                Err(error) => {
                    let value = error.to_string();
                    ChatMessage::ToolResult {
                        content: value.clone(),
                        tool_call_id: call.id.clone(),
                        tool_name: Some(call.function.name.clone()),
                        output: crate::llm::tool_output::ToolResultOutput::ErrorText { value },
                    }
                }
            };
            if let Some(journal) = ctx.journal {
                journal.tool_finished(call, &message);
            }
            transcript.push(message);
        }
        let stopped_by_cap = rounds >= ctx.max_iterations;
        if stopped_by_cap || ctx.journal.is_some_and(RunJournal::finished) {
            return Ok(TurnOutcome {
                final_text: outcome.text,
                messages: transcript,
                usage,
                rounds,
                stopped_by_cap,
            });
        }
        if let Some(compacted) = compact_transcript(
            ctx.transport,
            ctx.provider,
            &transcript,
            tools.as_deref(),
            outcome.usage,
            ctx.context_window,
        )
        .await
        {
            transcript = compacted;
        }
    }
}

fn turn_error(
    error: StreamError,
    messages: Vec<ChatMessage>,
    usage: TokenUsage,
    rounds: usize,
) -> TurnError {
    TurnError {
        error,
        messages,
        usage,
        rounds,
        profile_failure: false,
    }
}

async fn call_model<T: Transport>(
    ctx: TurnContext<'_, T>,
    request: &ModelRequest,
    media_limit: &mut u64,
    on_event: &mut (dyn FnMut(StreamEvent) + Send),
) -> Result<StreamOutcome, StreamError> {
    let mut request = request.clone();
    let (fitted, _) = fit_media_messages(&request.messages, *media_limit);
    request.messages = fitted;
    if let Some(journal) = ctx.journal {
        journal.request(&request.messages);
    }
    let mut result = stream_chat(ctx.transport, ctx.provider, &request, &mut *on_event).await;
    if let Err(error) = &result
        && refused_for_size(error)
    {
        let sizes = media_sizes_of(&request.messages);
        if let Some(limit) = retry_limit(&sizes) {
            let total: u64 = sizes.iter().sum();
            *media_limit = limit;
            let (lighter, changed) = fit_media_messages(&request.messages, limit);
            if changed {
                crate::log_warn!(
                    "[llm] request refused for its size with {total} bytes of media; sending it once more with up to {limit}"
                );
                request.messages = lighter;
                result = stream_chat(ctx.transport, ctx.provider, &request, &mut *on_event).await;
            }
        }
    }
    result
}

async fn run_tool<T: Transport>(
    ctx: TurnContext<'_, T>,
    call: &ToolCall,
) -> Result<crate::tools::ToolOutput, String> {
    let args: Value = if call.function.arguments.trim().is_empty() {
        Value::Object(Default::default())
    } else {
        serde_json::from_str(&call.function.arguments).map_err(|error| {
            crate::tools::schema_check::broken_arguments_content(
                &call.function.name,
                &call.function.arguments,
                &error,
            )
        })?
    };
    let Some(registry) = ctx.registry else {
        return Err(format!("unknown tool: {}", call.function.name));
    };
    let args = match registry.get(&call.function.name) {
        Some(tool) => {
            match crate::tools::schema_check::normalize_call(
                &call.function.name,
                &tool.parameters(),
                &args,
            ) {
                Ok(normalized) => normalized,
                Err(issues) => {
                    return Ok(crate::tools::ToolOutput::text(
                        crate::tools::schema_check::validation_error_content(
                            &call.function.name,
                            &args,
                            &issues,
                        ),
                    ));
                }
            }
        }
        None => args,
    };
    let mut scope = crate::tools::current_run_scope().unwrap_or_default();
    scope.tool_call = Some(crate::tools::SavedToolCall {
        name: call.function.name.clone(),
        input: args.clone(),
    });
    let timeout_ms = resolve_loop_timeouts(|name| std::env::var(name).ok()).tool_ms;
    let run = registry.run_within(
        timeout_ms,
        ctx.policy,
        ctx.approver,
        &call.function.name,
        args,
    );
    crate::tools::with_call_scope(scope, run)
        .await
        .map_err(|error| error.to_string())
}

pub type SharedRegistry = Arc<ToolRegistry>;
