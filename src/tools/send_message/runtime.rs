//! Delivery runtime for `send_message`: validation, gating, reactions, silence and staging.
use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::{Map, Value, json};

use crate::session::{SessionStore, TranscriptMessage, TranscriptRole};
use crate::tools::context::{GateContext, gated};
use crate::tools::registry::{Tool, ToolError, ToolOutput};
use crate::tools::run_scope::current_run_scope;

use super::refs::{ChannelDelivery, ChannelSender, ReactRef, SendRef, SendResult};
use super::{DeliveryBubble, INVALID_JSON, SILENT_TOKEN, ValidDelivery, validate_delivery};

pub struct SendMessageTool {
    ctx: GateContext,
    send_ref: SendRef,
    react_ref: Option<ReactRef>,
    worker: bool,
}

impl SendMessageTool {
    pub fn new(ctx: GateContext, send_ref: SendRef) -> Self {
        SendMessageTool {
            ctx,
            send_ref,
            react_ref: None,
            worker: false,
        }
    }

    pub fn routine(ctx: GateContext, send_ref: SendRef) -> Self {
        SendMessageTool {
            worker: true,
            ..SendMessageTool::new(ctx, send_ref)
        }
    }

    pub fn with_react(mut self, react_ref: ReactRef) -> Self {
        self.react_ref = Some(react_ref);
        self
    }
}

fn preparation_failure(reason: impl Into<String>, index: Option<usize>) -> SendResult {
    let mut result = SendResult::failure(reason);
    result.index = index;
    result
}

fn prepare(ctx: &GateContext, input: &Value, worker: bool) -> Result<ValidDelivery, SendResult> {
    if input
        .as_object()
        .is_some_and(|object| object.contains_key(INVALID_JSON))
    {
        return Err(SendResult::failure("The arguments are not valid JSON."));
    }
    let source = if worker {
        let mut object = Map::new();
        object.insert("kind".to_owned(), Value::String("message".to_owned()));
        if let Some(entries) = input.as_object() {
            for (key, value) in entries {
                object.insert(key.clone(), value.clone());
            }
        }
        Value::Object(object)
    } else {
        input.clone()
    };
    let validation = validate_delivery(&source, &ctx.data_dir)
        .map_err(|failure| preparation_failure(failure.reason, failure.index))?;
    if worker {
        let invalid = match &validation {
            ValidDelivery::Emoji { .. } => true,
            ValidDelivery::Silent => false,
            ValidDelivery::Bubbles { bubbles, reply_to } => {
                reply_to.is_some()
                    || bubbles.len() != 1
                    || !bubbles
                        .first()
                        .is_some_and(|bubble| bubble.media.is_empty())
            }
        };
        if invalid {
            return Err(SendResult::failure(
                "A routine finishes with one text or [SILENT].",
            ));
        }
    }
    Ok(validation)
}

fn internal_context(input: &Value, automated: bool) -> String {
    if !automated {
        return String::new();
    }
    input
        .get("context")
        .and_then(Value::as_str)
        .map(|context| crate::review::redact(context.trim()))
        .unwrap_or_default()
}

fn retryable(target: &SendRef, reason: impl Into<String>) -> SendResult {
    target.set_attempted(false);
    SendResult::failure(reason)
}

async fn legacy_delivery(
    sender: Arc<dyn ChannelSender>,
    bubbles: &[DeliveryBubble],
    reply_to: Option<u64>,
) -> Option<ChannelDelivery> {
    let mut status = ChannelDelivery::Delivered;
    for bubble in bubbles {
        let mut lines = vec![bubble.text.clone()];
        for path in &bubble.media {
            lines.push(format!("MEDIA:{path}"));
        }
        let text = lines
            .into_iter()
            .filter(|line| !line.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        let result = sender.send_text(&text, None, reply_to).await?;
        if result == ChannelDelivery::Failed {
            return Some(result);
        }
        if result == ChannelDelivery::Queued {
            status = result;
        }
    }
    Some(status)
}

async fn record_context(ctx: &GateContext, scope_session: Option<String>, context: &str) {
    if context.is_empty() {
        return;
    }
    let Ok(db) = crate::storage::open_db(&ctx.data_dir) else {
        return;
    };
    let store = SessionStore::open(db);
    let session = scope_session.or_else(|| store.default_session_id().ok());
    let Some(session) = session else {
        return;
    };
    let mut message = TranscriptMessage::new(TranscriptRole::User, format!("[context] {context}"));
    message.name = Some("context".to_owned());
    let _ = store.append_messages(&session, &[message]);
}

/// Delivers one `send_message` call against the current run's target or the fallback ref.
pub async fn handle_send_message(
    ctx: &GateContext,
    fallback: &SendRef,
    react_fallback: Option<&ReactRef>,
    input: &Value,
    worker: bool,
) -> Result<SendResult, ToolError> {
    let scope = current_run_scope();
    let target = scope
        .as_ref()
        .and_then(|scope| scope.send_ref.clone())
        .unwrap_or_else(|| fallback.clone());
    if target.attempted() || target.used() || target.silent() {
        return Ok(SendResult::failure(
            "send_message can only be called once per turn.",
        ));
    }
    let validation = match prepare(ctx, input, worker) {
        Ok(validation) => validation,
        Err(failure) => return Ok(failure),
    };
    let automated = worker
        || scope.as_ref().is_some_and(|scope| {
            scope.routine_name.is_some() || scope.worker || scope.non_interactive
        });
    let context = internal_context(input, automated);
    let react_ref = scope
        .as_ref()
        .and_then(|scope| scope.react_ref.clone())
        .or_else(|| react_fallback.cloned());
    let sender = target.sender();
    let voice = scope.as_ref().and_then(|scope| scope.voice.clone());
    let stage_context = context.clone();
    target.set_attempted(true);
    let outcome = gated("send_message", ctx, input, || async move {
        if let Some(voice) = voice.filter(|voice| voice.connected())
            && let ValidDelivery::Bubbles { bubbles, reply_to } = &validation
        {
            if voice.live() {
                for (index, bubble) in bubbles.iter().enumerate() {
                    if !bubble.media.is_empty()
                        && let Some(sender) = &sender
                        && sender
                            .send_bubbles(std::slice::from_ref(bubble), *reply_to)
                            .await
                            == Some(ChannelDelivery::Failed)
                    {
                        return Ok(retryable(
                            &target,
                            format!(
                                "Bubble {index} could not be delivered; send only from that one on."
                            ),
                        ));
                    }
                    if !bubble.text.trim().is_empty() {
                        voice.speak(&bubble.text);
                    }
                }
            }
            target.set_used(true);
            return Ok(SendResult {
                delivered: voice.live(),
                ..SendResult::delivered()
            });
        }
        if worker {
            let silent = !matches!(validation, ValidDelivery::Bubbles { .. });
            let text = match &validation {
                ValidDelivery::Bubbles { bubbles, .. } => bubbles[0].text.clone(),
                _ => SILENT_TOKEN.to_owned(),
            };
            target.stage(&text, Some(&stage_context), silent);
            return Ok(SendResult {
                delivered: false,
                reason: None,
                index: None,
                silent: Some(silent),
                queued: None,
                staged: Some(true),
                note: None,
            });
        }
        match validation {
            ValidDelivery::Emoji { emoji, reply_to } => {
                let Some(react) = react_ref.as_ref() else {
                    return Ok(retryable(
                        &target,
                        "The channel does not support reactions.",
                    ));
                };
                match react.react(reply_to, &emoji).await {
                    None => Ok(retryable(
                        &target,
                        "The channel does not support reactions.",
                    )),
                    Some(Err(_)) => Ok(retryable(
                        &target,
                        "The channel rejected the reaction or its target.",
                    )),
                    Some(Ok(())) => {
                        target.set_used(true);
                        Ok(SendResult::delivered())
                    }
                }
            }
            ValidDelivery::Silent => {
                target.set_silent(true);
                Ok(SendResult::silent())
            }
            ValidDelivery::Bubbles { bubbles, reply_to } => {
                let Some(sender) = sender else {
                    return Ok(SendResult::note(
                        "no delivery channel; put the message in your text output instead",
                    ));
                };
                let status = match sender.send_bubbles(&bubbles, reply_to).await {
                    Some(status) => Some(status),
                    None => legacy_delivery(sender.clone(), &bubbles, reply_to).await,
                };
                let Some(status) = status else {
                    return Ok(SendResult::note(
                        "no delivery channel; put the message in your text output instead",
                    ));
                };
                if status == ChannelDelivery::Failed {
                    return Ok(retryable(&target, "The channel rejected the delivery."));
                }
                target.set_used(true);
                if status == ChannelDelivery::Queued {
                    Ok(SendResult::queued())
                } else {
                    Ok(SendResult::delivered())
                }
            }
        }
    })
    .await?;
    if !worker
        && !context.is_empty()
        && (outcome.delivered || outcome.queued == Some(true) || outcome.silent == Some(true))
    {
        record_context(ctx, scope.and_then(|scope| scope.chat_session_id), &context).await;
    }
    Ok(outcome)
}

pub fn description(worker: bool) -> String {
    if worker {
        "Close this turn with one text for its channel or [SILENT] for silence. On the final turn after any call, either can include private context for the main agent. Write a notice as this person's friend would type it, in their dialect, with no colon, semicolon, guillemets or final period.".to_owned()
    } else {
        "Delivers the complete answer or result and closes the turn. Finish and verify the work first. To answer several messages separately, make their calls in the same step. Write it as this person's friend would type it, in their dialect, with no colon, semicolon, guillemets or final period. kind is required. replyTo (the id from [msg:N]) is required for reply and react, and emoji for react. Pass 1 to 4 short bubbles, each with text and/or media; a widget is shown with the widget tool before this call. Audio and files travel in a bubble's media list, never as markers in its text. When there is nothing to send, pass one bubble containing only \"[SILENT]\".".to_owned()
    }
}

pub fn input_schema(worker: bool) -> Value {
    let context = json!({
        "type": "string", "maxLength": 2000,
        "description": "Automated runs only. Private evidence for the main agent's next turn, also with [SILENT]. Keep the source, decision and remaining action separate from the visible text."
    });
    if worker {
        return json!({
            "type": "object",
            "properties": {
                "text": {
                    "type": "string", "minLength": 1, "maxLength": 8000,
                    "description": "The result for this turn's channel, or [SILENT]."
                },
                "context": context
            },
            "required": ["text"]
        });
    }
    json!({
        "type": "object",
        "properties": {
            "kind": {
                "type": "string", "enum": ["message", "reply", "react"],
                "description": "'message' is the default. 'reply' quotes one of their messages, only when there are several and they could not tell which one you are answering. 'react' puts an emoji on a message, alone or next to an answer. Required."
            },
            "replyTo": {
                "type": ["string", "number"],
                "description": "Message id from the [msg:N] tag, required for reply or react."
            },
            "emoji": {
                "type": "string", "minLength": 1, "maxLength": 32,
                "description": "One emoji for a 'react' delivery."
            },
            "bubbles": {
                "type": "array", "minItems": 1, "maxItems": 4,
                "description": "Chat messages in delivery order. Files and audio attach through each bubble's media list, never as markers in its text.",
                "items": {
                    "type": "object",
                    "properties": {
                        "text": {"type": "string", "minLength": 1, "maxLength": 8000},
                        "media": {
                            "type": "array", "items": {"type": "string"},
                            "description": "Absolute paths of existing files"
                        }
                    }
                }
            },
            "text": {
                "type": "string", "minLength": 1, "maxLength": 8000,
                "description": "Legacy single-message input. Prefer bubbles."
            },
            "context": context
        },
        "required": ["kind"]
    })
}

impl Tool for SendMessageTool {
    fn name(&self) -> &str {
        "send_message"
    }

    fn description(&self) -> String {
        description(self.worker)
    }

    fn parameters(&self) -> Value {
        input_schema(self.worker)
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let result = handle_send_message(
                &self.ctx,
                &self.send_ref,
                self.react_ref.as_ref(),
                &args,
                self.worker,
            )
            .await?;
            serde_json::to_string(&result)
                .map(ToolOutput::text)
                .map_err(|error| ToolError::Failed(error.to_string()))
        })
    }
}
