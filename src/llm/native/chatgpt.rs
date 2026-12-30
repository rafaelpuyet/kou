//! ChatGPT's plan through the official client the person installed and signed in to.
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use futures_util::stream::BoxStream;
use serde_json::{Value, json};

use super::chatgpt_history::{history_items, split_turn};
use super::chatgpt_rpc::{ChatgptRpc, failure};
use super::client::{NativeEvent, NativeFailure, NativeRequest, NativeSession, NativeToolResult};
use super::event_queue::EventQueue;
use super::process::find_program;
use crate::llm::messages::ChatMessage;
use crate::llm::stream::StreamError;

#[derive(Clone)]
struct Session {
    shared: Arc<Shared>,
}

mod access;
mod model;
mod session;

pub use access::{ChatgptClient, chatgpt_client};
pub use model::ChatgptOptions;
use model::supported;
use session::{Shared, State};

impl NativeSession for Session {
    fn read(&self) -> BoxStream<'_, Result<NativeEvent, StreamError>> {
        self.shared.events.read()
    }

    fn answer(&self, results: Vec<NativeToolResult>) {
        self.shared.answer(results);
    }

    fn resume(&self, messages: Vec<ChatMessage>, results: Vec<NativeToolResult>) -> bool {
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

pub(super) fn start(request: NativeRequest, options: ChatgptOptions) -> Arc<dyn NativeSession> {
    let names = request
        .tools
        .iter()
        .map(|tool| tool.function.name.clone())
        .collect();
    let shared = Arc::new(Shared {
        state: Mutex::new(State {
            thread: String::new(),
            effort: None,
            turn: None,
            calls: 0,
            counts: None,
            rpc: None,
            closed: false,
            failed: false,
            muted: false,
            asked: HashMap::new(),
            answers: HashMap::new(),
            stopping: None,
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

async fn run(shared: Arc<Shared>, request: NativeRequest, options: ChatgptOptions) {
    let program = options.program.clone().or_else(|| find_program("codex"));
    let Some(program) = program else {
        shared.fail(failure(
            NativeFailure::Missing,
            "ChatGPT's client is not installed.",
        ));
        return;
    };
    let for_message = shared.clone();
    let for_end = shared.clone();
    let rpc = ChatgptRpc::new(
        &program,
        options.home.as_deref(),
        &options.overrides,
        Arc::new(move |message| for_message.receive(message)),
        Arc::new(move |error| for_end.fail(error)),
    );
    shared.lock().rpc = Some(rpc.clone());
    let version = match rpc.open().await {
        Ok(version) => version,
        Err(error) => {
            shared.fail(error);
            return;
        }
    };
    if !supported(&version) {
        shared.fail(failure(
            NativeFailure::Missing,
            "ChatGPT's client needs an update.",
        ));
        return;
    }
    let dynamic_tools: Vec<Value> = request
        .tools
        .iter()
        .map(|tool| {
            json!({
                "type": "function",
                "name": tool.function.name,
                "description": tool.function.description.clone().unwrap_or_default(),
                "inputSchema": tool.function.parameters
            })
        })
        .collect();
    let started = match rpc
        .call(
            "thread/start",
            json!({
                "model": request.model,
                "modelProvider": options.provider.clone().unwrap_or_else(|| "openai".to_owned()),
                "ephemeral": true,
                "isolatedDynamicTools": true,
                "environments": [],
                "approvalPolicy": "never",
                "sandbox": "read-only",
                "baseInstructions": request.system,
                "developerInstructions": "",
                "dynamicTools": dynamic_tools,
                "experimentalRawEvents": true
            }),
        )
        .await
    {
        Ok(value) => value,
        Err(error) => {
            shared.fail(error);
            return;
        }
    };
    let thread = started
        .get("thread")
        .and_then(|thread| thread.get("id"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    shared.lock().thread = thread.clone();
    let (history, input) = split_turn(history_items(&request.messages));
    if !history.is_empty()
        && let Err(error) = rpc
            .call(
                "thread/inject_items",
                json!({ "threadId": thread, "items": history }),
            )
            .await
    {
        shared.fail(error);
        return;
    }
    if let Some(effort) = request
        .reasoning
        .clone()
        .filter(|level| level != "provider-default")
    {
        shared.lock().effort = Some(effort);
    }
    shared.begin(input).await;
}
