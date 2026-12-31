//! Google's plan through the Antigravity the person installed and signed in to. It runs its own loop, unmodified.
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use futures_util::stream::BoxStream;
use serde_json::json;

use super::antigravity_prompt::{conversation_of, prompt_of};
use super::client::{
    NativeClientId, NativeEvent, NativeFailure, NativeRequest, NativeSession, NativeToolResult,
    native_error,
};
use super::event_queue::EventQueue;
use super::tool_server::serve_tools;
use crate::llm::stream::StreamError;

#[derive(Clone)]
struct Session {
    shared: Arc<Shared>,
}

mod flow;
mod model;
mod program;
mod session;

use flow::wait_done;
pub(crate) use model::LEVELS;
use model::Tokens;
pub use model::environment;
pub use program::{AntigravityProgram, Opened};
use session::{Commands, Shared, State};

impl NativeSession for Session {
    fn read(&self) -> BoxStream<'_, Result<NativeEvent, StreamError>> {
        self.shared.events.read()
    }

    fn answer(&self, results: Vec<NativeToolResult>) {
        self.shared.answer(results);
    }

    fn resume(
        &self,
        messages: Vec<crate::llm::messages::ChatMessage>,
        results: Vec<NativeToolResult>,
    ) -> bool {
        self.shared.resume(messages, results)
    }

    fn can_resume(&self) -> bool {
        true
    }

    fn interrupt(&self) -> bool {
        self.shared.interrupt()
    }

    fn close(&self) {
        self.shared.close();
    }
}

fn model_for(models: &[String], request: &NativeRequest) -> Result<String, StreamError> {
    let levels: Vec<&str> = LEVELS
        .iter()
        .copied()
        .filter(|level| {
            models
                .iter()
                .any(|model| model == &format!("{}-{level}", request.model))
        })
        .collect();
    if levels.is_empty() {
        if models.iter().any(|model| model == &request.model) {
            return Ok(request.model.clone());
        }
        return Err(native_error(
            NativeClientId::Antigravity,
            NativeFailure::NotAllowed,
            "This Google plan does not offer the model.",
        ));
    }
    let wanted = match request.reasoning.as_deref() {
        None | Some("provider-default") => "medium",
        Some(level) => level,
    };
    let chosen = if levels.contains(&wanted) {
        wanted
    } else if LEVELS.contains(&wanted) {
        levels.last().copied().unwrap_or("medium")
    } else {
        levels.first().copied().unwrap_or("medium")
    };
    Ok(format!("{}-{chosen}", request.model))
}

pub(crate) fn start(
    request: NativeRequest,
    program_path: Option<PathBuf>,
) -> Arc<dyn NativeSession> {
    let shared = Arc::new(Shared {
        state: Mutex::new(State {
            program: None,
            server: None,
            seen: Tokens::default(),
            reported: Tokens::default(),
            commands: Commands::new(),
            replay: None,
            closed: false,
            stopped: false,
            session_id: String::new(),
            asking: None,
            asked: 0,
            muted: false,
            notice: String::new(),
        }),
        events: Arc::new(EventQueue::new()),
    });
    let session = Arc::new(Session {
        shared: shared.clone(),
    });
    let runner = shared.clone();
    tokio::spawn(async move {
        run(runner, request, program_path).await;
    });
    session
}

async fn run(shared: Arc<Shared>, request: NativeRequest, program_path: Option<PathBuf>) {
    let Some(program_path) = program_path else {
        shared.fail(native_error(
            NativeClientId::Antigravity,
            NativeFailure::Missing,
            "Antigravity is not installed.",
        ));
        return;
    };
    let names: Vec<String> = request
        .tools
        .iter()
        .map(|tool| tool.function.name.clone())
        .collect();
    let server = if !names.is_empty() {
        let for_call = shared.clone();
        let call_names = names.clone();
        match serve_tools(
            &request.tools,
            Some(Arc::new(move |name, input| {
                for_call.called(&call_names, name, input)
            })),
        )
        .await
        {
            Ok(server) => Some(server),
            Err(_) => {
                shared.fail(native_error(
                    NativeClientId::Antigravity,
                    NativeFailure::Failed,
                    "Antigravity could not be prepared.",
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
    let program = Arc::new(AntigravityProgram::new(
        &program_path,
        &request.system,
        server.as_deref(),
        &names,
        Arc::new(move |message| for_message.receive(message)),
        Arc::new(move |error| for_end.fail(error)),
    ));
    shared.lock().program = Some(program.clone());
    let mut opened = match program.open().await {
        Ok(opened) => opened,
        Err(error) => {
            shared.fail(error);
            return;
        }
    };
    if opened.models.is_empty() {
        let error = if opened.plan {
            native_error(
                NativeClientId::Antigravity,
                NativeFailure::Failed,
                "Antigravity did not list its models.",
            )
        } else {
            native_error(
                NativeClientId::Antigravity,
                NativeFailure::SignedOut,
                "Antigravity is not signed in.",
            )
        };
        shared.fail(error);
        return;
    }
    if let Err(error) = shared.restricted().await {
        shared.fail(error);
        return;
    }
    let (past, now) = conversation_of(&request.messages);
    let recalled = if !past.is_empty() {
        shared.recall(&program, &opened.session_id, &past).await
    } else {
        false
    };
    if !past.is_empty() && !recalled {
        shared.new_commands();
        match program.new_conversation().await {
            Ok(next) => opened.session_id = next.session_id,
            Err(error) => {
                shared.fail(error);
                return;
            }
        }
    }
    if !past.is_empty()
        && let Err(error) = shared.restricted().await
    {
        shared.fail(error);
        return;
    }
    let model = match model_for(&opened.models, &request) {
        Ok(model) => model,
        Err(error) => {
            shared.fail(error);
            return;
        }
    };
    if let Err(error) = program
        .rpc
        .call(
            "session/set_model",
            json!({ "sessionId": opened.session_id, "modelId": model }),
        )
        .await
    {
        shared.fail(error);
        return;
    }
    shared.lock().session_id = opened.session_id;
    let prompt = prompt_of(now, if recalled { &[] } else { &past });
    let receiver = shared.spawn_prompt(prompt, None, Vec::new());
    shared.lock().asking = Some(receiver.clone());
    wait_done(receiver).await;
}
