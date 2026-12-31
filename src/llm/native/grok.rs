//! The Grok plan through the Grok Build the person installed and signed in to. It runs its own loop, unmodified.
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use futures_util::stream::BoxStream;
use serde_json::{Value, json};

use super::client::{
    FinishReason, NativeEvent, NativeFailure, NativeRequest, NativeSession, NativeToolResult,
};
use super::event_queue::EventQueue;
use super::grok_history::system_with;
use super::grok_home::profile;
use super::process::find_program;
use super::tool_server::serve_tools;
use crate::llm::stream::StreamError;

#[derive(Clone)]
struct Session {
    shared: Arc<Shared>,
}

mod access;
mod model;
mod program;
mod session;

pub use access::{GrokClient, grok_client};
pub use model::GrokOptions;
use model::{LEVELS, failure};
use program::GrokProgram;
use session::{Shared, State};

impl NativeSession for Session {
    fn read(&self) -> BoxStream<'_, Result<NativeEvent, StreamError>> {
        self.shared.events.read()
    }

    fn answer(&self, results: Vec<NativeToolResult>) {
        self.shared.answer(results);
    }

    fn close(&self) {
        self.shared.close();
    }
}

pub(super) fn start(request: NativeRequest, options: GrokOptions) -> Arc<dyn NativeSession> {
    let names = request
        .tools
        .iter()
        .map(|tool| tool.function.name.clone())
        .collect();
    let shared = Arc::new(Shared {
        state: Mutex::new(State {
            program: None,
            server: None,
            session_id: None,
            written: BTreeMap::new(),
            asked: Vec::new(),
            spent: Vec::new(),
            closed: false,
            stopped: false,
            late_generation: 0,
        }),
        events: Arc::new(EventQueue::new()),
        names,
    });
    let session = Arc::new(Session {
        shared: shared.clone(),
    });
    let runner = shared.clone();
    tokio::spawn(async move {
        run(runner, request, options).await;
    });
    session
}

async fn run(shared: Arc<Shared>, request: NativeRequest, options: GrokOptions) {
    let path = options.program.clone().or_else(|| find_program("grok"));
    let Some(path) = path else {
        shared.fail(failure(NativeFailure::Missing, "Grok is not installed."));
        return;
    };
    let server = if !request.tools.is_empty() {
        let for_call = shared.clone();
        match serve_tools(
            &request.tools,
            Some(Arc::new(move |name, input| for_call.called(name, input))),
        )
        .await
        {
            Ok(server) => Some(server),
            Err(_) => {
                shared.fail(failure(
                    NativeFailure::Failed,
                    "Grok could not be prepared.",
                ));
                return;
            }
        }
    } else {
        None
    };
    shared.lock().server = server.clone();
    if shared.lock().closed {
        if let Some(server) = server {
            server.close();
        }
        return;
    }
    let for_message = shared.clone();
    let for_end = shared.clone();
    let program = GrokProgram::new(
        &path,
        Arc::new(move |message| for_message.receive(message)),
        Arc::new(move |error| for_end.fail(error)),
    );
    shared.lock().program = Some(program.clone());
    if let Err(error) = program.sign_in().await {
        shared.fail(error);
        return;
    }
    let system = system_with(&request.system, &request.tools);
    let session_id = program
        .home
        .save(&request.model, &system, &request.messages)
        .await;
    shared.lock().session_id = Some(session_id.clone());
    if shared.lock().closed {
        program.home.remove(&session_id);
        return;
    }
    let mcp_servers = match &server {
        Some(server) => json!([{
            "type": "http",
            "name": "kou",
            "url": server.url,
            "headers": [{ "name": "Authorization", "value": format!("Bearer {}", server.token) }]
        }]),
        None => json!([]),
    };
    let loaded = match program
        .rpc
        .call(
            "session/load",
            json!({
                "sessionId": session_id,
                "cwd": program.home.work,
                "mcpServers": mcp_servers,
                "_meta": { "systemPromptOverride": system, "agentProfile": profile() }
            }),
        )
        .await
    {
        Ok(loaded) => loaded,
        Err(error) => {
            shared.fail(error);
            return;
        }
    };
    let current = loaded
        .get("models")
        .and_then(|models| models.get("currentModelId"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if current != request.model {
        shared.fail(failure(
            NativeFailure::NotAllowed,
            "This Grok plan does not offer the model.",
        ));
        return;
    }
    let reasoning = request
        .reasoning
        .as_deref()
        .filter(|level| *level != "provider-default");
    if let Some(level) = reasoning {
        let has_effort = loaded
            .get("configOptions")
            .and_then(Value::as_array)
            .is_some_and(|options| {
                options.iter().any(|option| {
                    option.get("id").and_then(Value::as_str) == Some("reasoning_effort")
                })
            });
        if has_effort
            && let Err(error) = program
                .rpc
                .call(
                    "session/set_config_option",
                    json!({
                        "sessionId": session_id,
                        "configId": "reasoning_effort",
                        "value": if LEVELS.contains(&level) { level } else { "low" }
                    }),
                )
                .await
        {
            shared.fail(error);
            return;
        }
    }
    match program
        .rpc
        .call(
            "session/prompt",
            json!({
                "sessionId": session_id,
                "prompt": [{ "type": "text", "text": "Answer my last message." }]
            }),
        )
        .await
    {
        Ok(result) => {
            let reason = match result.get("stopReason").and_then(Value::as_str) {
                Some("max_tokens") => FinishReason::Length,
                Some("refusal") => FinishReason::ContentFilter,
                _ => FinishReason::Stop,
            };
            shared.finish(reason);
        }
        Err(error) => shared.fail(error),
    }
}
