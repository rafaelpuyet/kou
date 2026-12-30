//! Tool execution inside a turn: definitions, policy/approval prep, previews, `send_message`
//! batching and the injected question target.
use std::sync::Arc;

use futures_util::StreamExt;
use futures_util::future::BoxFuture;
use futures_util::stream::FuturesUnordered;
use kou_protocol::TurnPhase;
use serde_json::{Value, json};

use crate::gateway::turn::TurnRequest;
use crate::llm::messages::{ToolCall, ToolDefinition};
use crate::llm::stream::Transport;
use crate::tools::registry::ToolError;
use crate::tools::send_message::INVALID_JSON;
use crate::tools::{PermissionMode, ToolOutput, ViewPayload, ViewRef, Viewer};

use super::attempt::Run;
use super::engine::TurnEngine;
use super::errors::TurnFailure;
use super::events;

fn send_message_definition() -> ToolDefinition {
    ToolDefinition::function(
        "send_message",
        Some(crate::tools::send_message::description(false)),
        crate::tools::send_message::input_schema(false),
    )
}

fn clarify_definition() -> ToolDefinition {
    ToolDefinition::function(
        "clarify",
        Some("Asks the person one to five questions with optional choices.".to_owned()),
        json!({
            "type": "object",
            "properties": {
                "questions": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "question": { "type": "string" },
                            "options": { "type": "array", "items": { "type": "string" } }
                        },
                        "required": ["question"]
                    }
                }
            }
        }),
    )
}

impl<T: Transport> TurnEngine<T> {
    pub(crate) fn tool_definitions(&self) -> Vec<ToolDefinition> {
        let mut tools = self.active_registry().definitions(None);
        let has_send = tools
            .iter()
            .any(|tool| tool.function.name == "send_message");
        if !has_send && !self.options.subagent {
            tools.push(send_message_definition());
        }
        let has_clarify = tools.iter().any(|tool| tool.function.name == "clarify");
        if self.questioner.is_some() && !has_clarify {
            tools.push(clarify_definition());
        }
        tools
    }

    pub(crate) fn normalize_tool_calls(&self, calls: &mut [ToolCall]) {
        let definitions = self.tool_definitions();
        for call in calls {
            if call.function.arguments.trim().is_empty() {
                continue;
            }
            let Ok(value) = serde_json::from_str::<Value>(&call.function.arguments) else {
                if call.function.name == "send_message" {
                    call.function.arguments =
                        json!({INVALID_JSON: call.function.arguments}).to_string();
                }
                continue;
            };
            let Some(definition) = definitions
                .iter()
                .find(|tool| tool.function.name == call.function.name)
            else {
                continue;
            };
            call.function.arguments = crate::tools::schema_check::normalize_call(
                &call.function.name,
                &definition.function.parameters,
                &value,
            )
            .unwrap_or(value)
            .to_string();
        }
    }
}

fn value_of(content: &str) -> Value {
    serde_json::from_str(content).unwrap_or_else(|_| Value::String(content.to_owned()))
}

struct TurnViewer {
    turn: TurnRequest,
    notifier: Option<super::engine::ViewNotifier>,
}

impl Viewer for TurnViewer {
    fn show<'a>(&'a self, view: &'a ViewPayload) -> BoxFuture<'a, Result<(), String>> {
        let format = match view.format {
            crate::tools::ViewFormat::Html => kou_protocol::ViewFormat::Html,
            crate::tools::ViewFormat::Svg => kou_protocol::ViewFormat::Svg,
        };
        let result = match &self.notifier {
            Some(notify) => notify(&self.turn, view.title.clone(), view.code.clone(), format),
            None => events::view(&self.turn, view.title.clone(), view.code.clone(), format)
                .map_err(|error| error.to_string()),
        };
        Box::pin(async move { result.map(|_| ()) })
    }
}

impl<'a, T: Transport> Run<'a, T> {
    pub(crate) fn sync_delivery_flags(&self) {
        if let Some(checkpoint) = self.checkpoint {
            let _ = checkpoint.delivery(self.state.delivery.flags());
        }
    }

    pub(crate) fn finish_tool_checkpoint(&self, id: &str, content: &str, error: Option<String>) {
        if let Some(checkpoint) = self.checkpoint {
            if error.is_some() {
                let _ = checkpoint.tool_end(id, "tool-error", None, error);
            } else {
                let _ = checkpoint.tool_end(id, "tool-result", Some(value_of(content)), None);
            }
        }
    }

    pub(crate) async fn execute_tool_calls(
        &mut self,
        calls: &[ToolCall],
    ) -> Result<Vec<crate::llm::messages::ChatMessage>, TurnFailure> {
        let mut messages: Vec<Option<crate::llm::messages::ChatMessage>> = vec![None; calls.len()];
        let mut send_indices = Vec::new();
        let definitions = self.engine.tool_definitions();
        for (index, call) in calls.iter().enumerate() {
            let parsed = if call.function.arguments.trim().is_empty() {
                Ok(json!({}))
            } else {
                serde_json::from_str::<Value>(&call.function.arguments)
            };
            let Ok(value) = parsed else {
                continue;
            };
            let Some(definition) = definitions
                .iter()
                .find(|tool| tool.function.name == call.function.name)
            else {
                continue;
            };
            if let Err(issues) = crate::tools::schema_check::normalize_call(
                &call.function.name,
                &definition.function.parameters,
                &value,
            ) {
                let content = crate::tools::schema_check::validation_error_content(
                    &call.function.name,
                    &value,
                    &issues,
                );
                if let Some(checkpoint) = self.checkpoint {
                    let _ = checkpoint.tool_start(&call.id, &call.function.name, value.clone());
                    let _ =
                        checkpoint.tool_end(&call.id, "tool-error", None, Some(content.clone()));
                }
                self.publish_progress(&call.function.name, &value, None);
                self.state.tool_failure = Some(TurnFailure::from_text(
                    format!("Tool \"{}\" failed: {content}", call.function.name),
                    false,
                ));
                messages[index] = Some(error_result(call, content));
                continue;
            }
            if call.function.name == "send_message" {
                send_indices.push(index);
            }
        }
        if !send_indices.is_empty() {
            let outputs = self.run_send_batch(&send_indices, calls).await?;
            for (index, output) in send_indices.iter().zip(outputs) {
                messages[*index] = Some(crate::llm::messages::ChatMessage::tool_result(
                    &calls[*index],
                    output,
                ));
            }
        }
        let mut running = FuturesUnordered::new();
        for (index, call) in calls.iter().enumerate() {
            if messages[index].is_some() {
                continue;
            }
            match self.prepare_tool(call).await? {
                Prepared::Answered(message) => messages[index] = Some(message),
                Prepared::Ready(args) => {
                    let work = self.start_tool(&call.function.name, args.clone());
                    running.push(async move { (index, args, work.await) });
                }
            }
        }
        while !running.is_empty() {
            let next = self.wait_or_cancel(running.next()).await;
            match next {
                Ok(Some((index, args, result))) => {
                    messages[index] = Some(self.finish_tool(&calls[index], &args, result));
                }
                Ok(None) => break,
                Err(failure) => {
                    for (call, _) in calls.iter().zip(&messages).filter(|(_, m)| m.is_none()) {
                        self.finish_tool_checkpoint(&call.id, "", Some(failure.message.clone()));
                    }
                    return Err(failure);
                }
            }
        }
        let mut rows = Vec::with_capacity(calls.len());
        for message in messages.into_iter().flatten() {
            self.state.messages.push(message.clone());
            rows.push(message);
        }
        Ok(rows)
    }

    fn publish_progress(&mut self, name: &str, args: &Value, output: Option<&Value>) {
        if crate::agent::tool_preview::is_silent_tool_progress(name) {
            return;
        }
        let progress = crate::agent::tool_preview::tool_progress(name, Some(args), output);
        self.emit_progress(&progress.tool, &progress.detail, progress.outcome);
        if let Some(observer) = self.observer {
            observer.on_progress(&progress.tool, &progress.detail);
        }
    }

    async fn prepare_tool(&mut self, call: &ToolCall) -> Result<Prepared, TurnFailure> {
        let name = call.function.name.clone();
        if self.closed() {
            return Ok(Prepared::Answered(
                crate::llm::messages::ChatMessage::tool_result(
                    call,
                    json!({"ok": false, "error": "The turn is already closed"}).to_string(),
                ),
            ));
        }
        let args: Value = if call.function.arguments.trim().is_empty() {
            json!({})
        } else {
            match serde_json::from_str::<Value>(&call.function.arguments) {
                Ok(value) => value,
                Err(error) => {
                    let message = crate::tools::schema_check::broken_arguments_content(
                        &name,
                        &call.function.arguments,
                        &error,
                    );
                    if let Some(checkpoint) = self.checkpoint {
                        let _ = checkpoint.tool_start(&call.id, &name, json!({}));
                        let _ = checkpoint.tool_end(
                            &call.id,
                            "tool-error",
                            None,
                            Some(message.clone()),
                        );
                    }
                    self.state.tool_failure = Some(TurnFailure::from_text(
                        format!("Tool \"{name}\" failed: {message}"),
                        false,
                    ));
                    return Ok(Prepared::Answered(error_result(call, message)));
                }
            }
        };
        let registry = self.engine.active_registry();
        let schema_ok = registry
            .get(&name)
            .map(|tool| crate::tools::valid_schema(&tool.parameters(), &args))
            .unwrap_or(true);
        if schema_ok {
            self.emit_phase(TurnPhase::Tool, Some(&name));
        }
        self.touch_activity();
        if let Some(checkpoint) = self.checkpoint {
            let _ = checkpoint.tool_start(&call.id, &name, args.clone());
        }
        if name == "clarify"
            && schema_ok
            && let Some(questioner) = self.engine.questioner.as_ref()
        {
            self.emit_phase(TurnPhase::Approval, Some(&name));
            let result = {
                let future = questioner.ask(self.turn, &args);
                self.wait_or_cancel(future).await
            };
            let content = match result {
                Err(failure) => {
                    self.finish_tool_checkpoint(&call.id, "", Some(failure.message.clone()));
                    return Err(failure);
                }
                Ok(Ok(answer)) => answer,
                Ok(Err(reason)) => json!({"ok": false, "error": reason}).to_string(),
            };
            self.finish_tool_checkpoint(&call.id, &content, None);
            return Ok(Prepared::Answered(
                crate::llm::messages::ChatMessage::tool_result(call, content),
            ));
        }
        let policy = self.engine.policy_snapshot();
        let verdict = policy.check(&name, Some(&args));
        if verdict.mode == PermissionMode::Ask {
            self.emit_phase(TurnPhase::Approval, Some(&name));
        }
        Ok(Prepared::Ready(args))
    }

    /// The call with everything it needs, so the tools of one step can run at the same time.
    fn start_tool(
        &self,
        name: &str,
        args: Value,
    ) -> BoxFuture<'static, Result<ToolOutput, ToolError>> {
        let name = name.to_owned();
        let policy = self.engine.policy_snapshot();
        let registry = self.engine.active_registry();
        let approver = self.engine.approver.clone();
        let timeout_ms = self.engine.options.tool_timeout_ms;
        let mut scope = crate::tools::current_run_scope().unwrap_or_default();
        scope.capabilities = Some(self.state.chosen.capabilities);
        scope.approver = scope.approver.or_else(|| approver.clone());
        if scope.session_id.is_none() {
            scope.session_id = Some(self.turn.session_id.clone());
        }
        if scope.chat_session_id.is_none() {
            scope.chat_session_id = Some(self.turn.session_id.clone());
        }
        if scope
            .view_ref
            .as_ref()
            .is_none_or(|view| !view.is_available())
        {
            scope.view_ref = Some(ViewRef::new(Arc::new(TurnViewer {
                turn: self.turn.clone(),
                notifier: self.engine.view_notifier.clone(),
            })));
        }
        scope.tool_call = Some(crate::tools::SavedToolCall {
            name: name.clone(),
            input: args.clone(),
        });
        Box::pin(crate::tools::with_call_scope(scope, async move {
            registry
                .run_within(timeout_ms, &policy, approver.as_deref(), &name, args)
                .await
        }))
    }

    fn finish_tool(
        &mut self,
        call: &ToolCall,
        args: &Value,
        result: Result<ToolOutput, ToolError>,
    ) -> crate::llm::messages::ChatMessage {
        let name = call.function.name.clone();
        match result {
            Ok(output) => {
                let parsed = value_of(&output.content);
                self.finish_tool_checkpoint(&call.id, &output.content, None);
                self.publish_progress(&name, args, Some(&parsed));
                let model_output = crate::tools::media::model_output_from_content(&output.content);
                match model_output {
                    crate::llm::tool_output::ToolResultOutput::Content { ref value } => {
                        let summary = content_summary(value);
                        crate::llm::messages::ChatMessage::ToolResult {
                            content: summary,
                            tool_call_id: call.id.clone(),
                            tool_name: Some(name),
                            output: model_output,
                        }
                    }
                    _ => crate::llm::messages::ChatMessage::tool_result(call, output.content),
                }
            }
            Err(error) => {
                let content = error.to_string();
                self.finish_tool_checkpoint(&call.id, &content, Some(error.to_string()));
                self.publish_progress(&name, args, None);
                if matches!(error, ToolError::Failed(_)) {
                    self.state.tool_failure = Some(TurnFailure::from_text(
                        format!("Tool \"{name}\" failed: {error}"),
                        false,
                    ));
                }
                error_result(call, content)
            }
        }
    }
}

enum Prepared {
    Answered(crate::llm::messages::ChatMessage),
    Ready(Value),
}

fn error_result(call: &ToolCall, content: String) -> crate::llm::messages::ChatMessage {
    crate::llm::messages::ChatMessage::ToolResult {
        content: content.clone(),
        tool_call_id: call.id.clone(),
        tool_name: Some(call.function.name.clone()),
        output: crate::llm::tool_output::ToolResultOutput::ErrorText { value: content },
    }
}

fn content_summary(parts: &[crate::llm::messages::ContentPart]) -> String {
    parts
        .iter()
        .map(|part| match part {
            crate::llm::messages::ContentPart::Text { text } => text.clone(),
            crate::llm::messages::ContentPart::File { .. } => "[media-ref]".to_owned(),
            crate::llm::messages::ContentPart::ImageUrl { .. } => "[image]".to_owned(),
        })
        .collect::<Vec<_>>()
        .join(" ")
}
