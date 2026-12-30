//! `send_message` batching, validation and delivery attempts inside a turn.
use serde_json::{Value, json};

use crate::llm::messages::ToolCall;
use crate::llm::stream::Transport;
use crate::tools::context::{Asked, SavedToolCall, authorize_asking};
use crate::tools::send_message::{DeliveryBubble, INVALID_JSON, ValidDelivery, validate_delivery};
use crate::tools::{GateContext, current_run_scope, with_call_scope};
use kou_protocol::TurnPhase;

use super::attempt::Run;
use super::delivery::DeliveryStatus;
use super::errors::TurnFailure;
struct SendCall {
    id: String,
    args: Value,
    validation: Result<ValidDelivery, (String, Option<usize>)>,
}

impl<'a, T: Transport> Run<'a, T> {
    async fn authorize_send(&self, args: &Value) -> Result<Result<(), String>, TurnFailure> {
        let ctx = GateContext::new(self.engine.data_dir.clone(), self.engine.policy_snapshot());
        let mut scope = current_run_scope().unwrap_or_default();
        scope
            .session_id
            .get_or_insert_with(|| self.turn.session_id.clone());
        scope.tool_call = Some(SavedToolCall {
            name: "send_message".to_owned(),
            input: args.clone(),
        });
        let asked = Asked {
            approver: self.engine.approver.as_deref(),
            ..Asked::default()
        };
        let allowed = authorize_asking("send_message", &ctx, args, asked);
        let allowed = with_call_scope(scope, self.wait_or_cancel(allowed)).await?;
        Ok(allowed.map_err(|blocked| blocked.to_string()))
    }

    /// Files go to the chat, which the call screen shows, and the words are spoken. Tells whether
    /// the person was still there, or which bubble failed.
    async fn speak(
        &self,
        bubbles: &[DeliveryBubble],
        reply_to: Option<u64>,
    ) -> Result<bool, usize> {
        let Some(voice) = self.voice.filter(|voice| voice.live()) else {
            return Ok(false);
        };
        for (index, bubble) in bubbles.iter().enumerate() {
            if !bubble.media.is_empty()
                && self
                    .delivery
                    .deliver(self.turn, std::slice::from_ref(bubble), reply_to)
                    .await
                    == DeliveryStatus::Failed
            {
                return Err(index);
            }
            if !bubble.text.trim().is_empty() {
                voice.speak(&bubble.text);
            }
        }
        Ok(voice.live())
    }

    pub(crate) async fn run_send_batch(
        &mut self,
        indices: &[usize],
        calls: &[ToolCall],
    ) -> Result<Vec<String>, TurnFailure> {
        let mut outputs = Vec::with_capacity(indices.len());
        let already_closed = self.state.delivery.attempted || self.state.delivery.closed();
        if already_closed {
            return Ok(indices
                .iter()
                .map(|index| {
                    let id = &calls[*index].id;
                    let content = json!({
                        "delivered": false,
                        "reason": "send_message can only be called once per turn."
                    })
                    .to_string();
                    let args = json!({});
                    if let Some(checkpoint) = self.checkpoint {
                        let _ = checkpoint.tool_start(id, "send_message", args);
                    }
                    self.finish_tool_checkpoint(id, &content, None);
                    content
                })
                .collect());
        }
        self.emit_phase(TurnPhase::Tool, Some("send_message"));
        let mut batch = Vec::with_capacity(indices.len());
        for idx in indices {
            let call = &calls[*idx];
            let raw = call.function.arguments.trim();
            let parsed = if raw.is_empty() {
                Ok(json!({}))
            } else {
                serde_json::from_str::<Value>(raw)
            };
            let (args, parse_error) = match parsed {
                Ok(args) if args.get(INVALID_JSON).is_none() => (args, None),
                _ => (
                    json!({}),
                    Some(("The arguments are not valid JSON.".to_owned(), None)),
                ),
            };
            if let Some(checkpoint) = self.checkpoint {
                let _ = checkpoint.tool_start(&call.id, "send_message", args.clone());
            }
            let validation = match parse_error {
                Some(failure) => Err(failure),
                None => match self.authorize_send(&args).await? {
                    Err(reason) => Err((reason, None)),
                    Ok(()) => match validate_delivery(&args, &self.engine.data_dir) {
                        Ok(valid) => Ok(valid),
                        Err(failure) => Err((failure.reason, failure.index)),
                    },
                },
            };
            batch.push(SendCall {
                id: call.id.clone(),
                args,
                validation,
            });
        }
        const NOTHING_DELIVERED: &str = "Batch rejected: nothing was delivered. Send every message again in the correct format, never mixed with [SILENT].";
        const NOT_SENT: &str = "Not delivered: an earlier message in the batch failed. Send only the ones that were not delivered.";
        let silent_count = batch
            .iter()
            .filter(|call| matches!(call.validation, Ok(ValidDelivery::Silent)))
            .count();
        let mixed_silent = silent_count > 0 && batch.len() > 1;
        let any_invalid = batch.iter().any(|call| call.validation.is_err());
        if any_invalid || mixed_silent {
            for call in batch {
                let (reason, index) = match &call.validation {
                    Err((reason, index)) => (reason.clone(), *index),
                    Ok(_) => (NOTHING_DELIVERED.to_owned(), None),
                };
                let error = match index {
                    Some(index) => json!({"delivered": false, "index": index, "reason": reason}),
                    None => json!({"delivered": false, "reason": reason}),
                };
                let content = error.to_string();
                let _ = &call.args;
                self.finish_tool_checkpoint(&call.id, &content, None);
                outputs.push(content);
            }
            return Ok(outputs);
        }
        self.state.delivery.attempted = true;
        self.sync_delivery_flags();
        let mut failed = false;
        let mut delivered_any = false;
        let mut silent_only = false;
        let mut results = vec![String::new(); batch.len()];
        for (position, call) in batch.iter().enumerate() {
            if failed {
                let content = json!({"delivered": false, "reason": NOT_SENT}).to_string();
                self.finish_tool_checkpoint(&call.id, &content, None);
                results[position] = content;
                continue;
            }
            let valid = match &call.validation {
                Ok(valid) => valid.clone(),
                Err(_) => unreachable!("validated above"),
            };
            let content = match valid {
                ValidDelivery::Silent => {
                    silent_only = true;
                    json!({"delivered": false, "silent": true}).to_string()
                }
                ValidDelivery::Emoji { emoji, reply_to } => {
                    let status = self.delivery.react(self.turn, reply_to, &emoji).await;
                    match status {
                        DeliveryStatus::Failed => {
                            failed = true;
                            json!({"delivered": false, "reason": "The channel rejected the reaction or its target."}).to_string()
                        }
                        DeliveryStatus::Queued => {
                            delivered_any = true;
                            json!({"delivered": false, "queued": true}).to_string()
                        }
                        DeliveryStatus::Delivered => {
                            delivered_any = true;
                            json!({"delivered": true}).to_string()
                        }
                    }
                }
                ValidDelivery::Bubbles { bubbles, reply_to } if self.in_call() => {
                    match self.speak(&bubbles, reply_to).await {
                        Ok(delivered) => {
                            delivered_any = true;
                            json!({"delivered": delivered}).to_string()
                        }
                        Err(index) => {
                            failed = true;
                            json!({"delivered": false, "reason": format!("Bubble {index} could not be delivered; send only from that one on.")})
                                .to_string()
                        }
                    }
                }
                ValidDelivery::Bubbles { bubbles, reply_to } => {
                    self.emit_phase(TurnPhase::Delivering, None);
                    let status = self.delivery.deliver(self.turn, &bubbles, reply_to).await;
                    match status {
                        DeliveryStatus::Failed => {
                            failed = true;
                            json!({"delivered": false, "reason": "The channel rejected the delivery."})
                                .to_string()
                        }
                        DeliveryStatus::Queued => {
                            delivered_any = true;
                            json!({"delivered": false, "queued": true}).to_string()
                        }
                        DeliveryStatus::Delivered => {
                            delivered_any = true;
                            json!({"delivered": true}).to_string()
                        }
                    }
                }
            };
            self.finish_tool_checkpoint(&call.id, &content, None);
            results[position] = content;
        }
        if failed {
            self.state.delivery.attempted = false;
            self.state.delivery.used = false;
            self.state.delivery.silent = false;
        } else {
            self.state.delivery.attempted = true;
            if silent_only {
                self.state.delivery.silent = true;
            } else if delivered_any {
                self.state.delivery.used = true;
            }
        }
        self.sync_delivery_flags();
        outputs.extend(results);
        Ok(outputs)
    }
}
