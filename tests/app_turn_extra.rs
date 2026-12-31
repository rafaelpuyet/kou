// Turn engine checkpoints, delivery and tool failures with scripted answers and in-memory stores.
use futures_util::future::BoxFuture;
use kou::app::LiveTurnRunner;
use kou::app::turn::{TurnCancellation, TurnEngine, TurnOptions};
use kou::config::Config;
use kou::gateway::event_store::EventStore;
use kou::gateway::turn::TurnRequest;
use kou::llm::catalog::builtin_catalog;
use kou::llm::stream::{Transport, TransportResponse};
use kou::session::{
    LEGACY_SESSION_ID, SessionStore, TranscriptMessage, TranscriptRole, TurnCheckpointStore,
    TurnOwner, create_turn_checkpoint_store,
};
use kou::tools::base::base_tools;
use kou::tools::{Policy, PolicyOptions, Tool, ToolError, ToolOutput, ToolRegistry};
use kou_protocol::{PushEvent, TurnErrorCode, TurnPhase, TurnState};
use serde_json::{Value, json};
use std::collections::{BTreeMap, VecDeque};
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};
#[derive(Clone)]
struct Scripted {
    answers: Arc<Mutex<VecDeque<(u16, String)>>>,
    requests: Arc<Mutex<Vec<Value>>>,
}
impl Scripted {
    fn new(answers: Vec<(u16, String)>) -> Self {
        Scripted {
            answers: Arc::new(Mutex::new(answers.into())),
            requests: Arc::new(Mutex::new(Vec::new())),
        }
    }
}
impl Transport for Scripted {
    async fn post(
        &self,
        _url: &str,
        _headers: BTreeMap<String, String>,
        body: Vec<u8>,
    ) -> Result<TransportResponse, String> {
        self.requests
            .lock()
            .unwrap()
            .push(serde_json::from_slice(&body).unwrap());
        let (status, body) = self
            .answers
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or((200, sse_text("ok")));
        Ok(TransportResponse { status, body })
    }
}
fn sse_text(text: &str) -> String {
    format!(
        "data: {{\"choices\":[{{\"delta\":{{\"content\":{}}}}}]}}\n\ndata: [DONE]\n\n",
        serde_json::to_string(text).unwrap()
    )
}
fn sse_tool_call(id: &str, name: &str, arguments: &str) -> String {
    format!(
        "data: {{\"choices\":[{{\"delta\":{{\"tool_calls\":[{{\"index\":0,\"id\":{},\"function\":{{\"name\":{},\"arguments\":{}}}}}]}},\"finish_reason\":\"tool_calls\"}}]}}\n\ndata: [DONE]\n\n",
        serde_json::to_string(id).unwrap(),
        serde_json::to_string(name).unwrap(),
        serde_json::to_string(arguments).unwrap(),
    )
}
struct ClosureTool {
    name: String,
    handler: Arc<dyn Fn(Value) -> Result<String, String> + Send + Sync>,
}
impl Tool for ClosureTool {
    fn name(&self) -> &str {
        &self.name
    }
    fn description(&self) -> String {
        format!("{} tool", self.name)
    }
    fn parameters(&self) -> Value {
        json!({"type": "object"})
    }
    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            (self.handler)(args)
                .map(ToolOutput::text)
                .map_err(ToolError::Failed)
        })
    }
}
fn tool(
    name: &str,
    handler: impl Fn(Value) -> Result<String, String> + Send + Sync + 'static,
) -> Arc<dyn Tool> {
    Arc::new(ClosureTool {
        name: name.to_owned(),
        handler: Arc::new(handler),
    })
}
fn config(fallback: bool) -> Config {
    let mut config = Config::default();
    let profile = config.model_profiles.get_mut("default").unwrap();
    profile.primary.provider = "openai".to_owned();
    profile.primary.model = "gpt-5".to_owned();
    profile.primary.reasoning = "high".to_owned();
    if fallback {
        let mut backup = profile.primary.clone();
        backup.model = "gpt-mini".to_owned();
        backup.reasoning = "low".to_owned();
        profile.fallback = Some(backup);
    } else {
        profile.fallback = None;
    }
    config
}
fn build_engine<T: Transport>(
    workspace: &Path,
    transport: T,
    extra: Vec<Arc<dyn Tool>>,
    data_dir: Option<&Path>,
) -> TurnEngine<T> {
    engine_with(workspace, &config(false), transport, extra, data_dir)
}
fn engine_with<T: Transport>(
    workspace: &Path,
    config: &Config,
    transport: T,
    extra: Vec<Arc<dyn Tool>>,
    data_dir: Option<&Path>,
) -> TurnEngine<T> {
    let mut registry = ToolRegistry::new();
    for tool in base_tools(workspace.to_path_buf()) {
        registry.register(tool).unwrap();
    }
    for tool in extra {
        registry.register(tool).unwrap();
    }
    let runner = LiveTurnRunner {
        transport,
        catalog: builtin_catalog(),
        model_profiles: config.model_profiles.clone(),
        default_profile: "default".to_owned(),
        registry: Arc::new(registry),
        policy: Policy::new(PolicyOptions::default()),
        system: "You are Kou".to_owned(),
        max_iterations: 8,
        env: Arc::new(|name| (name == "OPENAI_API_KEY").then(|| "sk-test".to_owned())),
        review_hook: None,
    };
    let options = TurnOptions {
        backoff_ms: Some(0),
        inactivity_ms: 0,
        ..TurnOptions::default()
    };
    let data_dir = data_dir.map_or_else(|| workspace.join("data"), Path::to_path_buf);
    TurnEngine::from_runner(runner, data_dir).with_options(options)
}
fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
}
fn session_with(sessions: &Arc<SessionStore>, text: &str) -> TurnRequest {
    sessions
        .append_messages(
            LEGACY_SESSION_ID,
            &[TranscriptMessage::new(TranscriptRole::User, text)],
        )
        .unwrap();
    let events = Arc::new(EventStore::in_memory().unwrap());
    TurnRequest {
        session_id: LEGACY_SESSION_ID.to_owned(),
        text: text.to_owned(),
        user_message_id: 1,
        reply_to: None,
        todo: None,
        retry: false,
        name: None,
        resume: None,
        voice: None,
        events,
        sessions: sessions.clone(),
    }
}
fn messages(events: &EventStore) -> Vec<(String, Option<String>)> {
    events
        .since(0, 100)
        .unwrap()
        .iter()
        .filter_map(|event| match event {
            PushEvent::Message(message) => Some((
                message.text.clone(),
                message.attachment.as_ref().map(|file| file.name.clone()),
            )),
            _ => None,
        })
        .collect()
}
#[test]
fn a_turn_persists_its_checkpoint_while_tooling_and_clears_it_at_the_end() {
    let dir = tempfile::TempDir::new().unwrap();
    let data = dir.path().join("data");
    let store_dir = data.clone();
    let inspect = tool("inspect", move |_| {
        let checkpoints = create_turn_checkpoint_store(&store_dir)
            .list(TurnOwner::Chat)
            .map_err(|error| error.to_string())?;
        let names: Vec<String> = checkpoints
            .iter()
            .flat_map(|checkpoint| checkpoint.calls.iter().map(|call| call.name.clone()))
            .collect();
        Ok(json!({
            "checkpoints": checkpoints.len(),
            "calls": names,
            "hasModelCall": checkpoints.iter().all(|checkpoint| checkpoint.messages.is_some()),
        })
        .to_string())
    });
    let transport = Scripted::new(vec![
        (200, sse_tool_call("call_1", "inspect", "{}")),
        (
            200,
            sse_tool_call(
                "call_send",
                "send_message",
                &json!({"kind": "message", "text": "done"}).to_string(),
            ),
        ),
    ]);
    let requests = transport.requests.clone();
    let engine = build_engine(dir.path(), transport, vec![inspect], Some(&data));
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let turn = session_with(&sessions, "check");
    runtime()
        .block_on(engine.run_turn(turn, TurnCancellation::new(), None))
        .unwrap();
    let requests = requests.lock().unwrap();
    let tool_result = requests[1]["messages"][3]["content"].as_str().unwrap();
    let result: Value = serde_json::from_str(tool_result).unwrap();
    assert_eq!(
        (
            result["checkpoints"].clone(),
            result["calls"].clone(),
            result["hasModelCall"].clone()
        ),
        (json!(1), json!(["inspect"]), json!(true))
    );
    drop(requests);
    let checkpoints = create_turn_checkpoint_store(&data)
        .list(TurnOwner::Chat)
        .unwrap();
    assert!(
        checkpoints.is_empty(),
        "the finished turn clears its checkpoint"
    );
}
#[test]
fn send_message_delivers_bubbles_in_order_and_silence_reaches_nothing() {
    let dir = tempfile::TempDir::new().unwrap();
    let file = dir.path().join("report file.txt");
    fs::write(&file, "report").unwrap();
    let args = json!({
        "kind": "message",
        "bubbles": [
            {"text": "first", "media": [file.display().to_string()]},
            {"text": "second"}
        ]
    })
    .to_string();
    let transport = Scripted::new(vec![(200, sse_tool_call("call_1", "send_message", &args))]);
    let engine = build_engine(dir.path(), transport, Vec::new(), None);
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let turn = session_with(&sessions, "deliver");
    let events = turn.events.clone();
    runtime()
        .block_on(engine.run_turn(turn, TurnCancellation::new(), None))
        .unwrap();
    assert_eq!(
        messages(&events),
        vec![
            ("first".to_owned(), Some("report file.txt".to_owned())),
            ("second".to_owned(), None)
        ]
    );
    let transcript = sessions.load_transcript(LEGACY_SESSION_ID).unwrap();
    assert_eq!(
        transcript
            .iter()
            .map(|row| row.role.as_str())
            .collect::<Vec<_>>(),
        vec!["user", "assistant", "tool"]
    );
    let silent = json!({"kind": "message", "text": "[SILENT]"}).to_string();
    let transport = Scripted::new(vec![(
        200,
        sse_tool_call("call_1", "send_message", &silent),
    )]);
    let engine = build_engine(dir.path(), transport, Vec::new(), None);
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let turn = session_with(&sessions, "stay quiet");
    let events = turn.events.clone();
    runtime()
        .block_on(engine.run_turn(turn, TurnCancellation::new(), None))
        .unwrap();
    assert!(messages(&events).is_empty());
    assert_eq!(
        sessions.load_transcript(LEGACY_SESSION_ID).unwrap().len(),
        1
    );
    let invalid = json!({
        "kind": "message",
        "bubbles": [{"text": "bad"}, {"media": [dir.path().join("missing.txt").display().to_string()]}]
    })
    .to_string();
    let recovered = json!({"kind": "message", "text": "recovered"}).to_string();
    let transport = Scripted::new(vec![
        (200, sse_tool_call("call_1", "send_message", &invalid)),
        (200, sse_tool_call("call_2", "send_message", &recovered)),
    ]);
    let engine = build_engine(dir.path(), transport, Vec::new(), None);
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let turn = session_with(&sessions, "retry");
    let events = turn.events.clone();
    runtime()
        .block_on(engine.run_turn(turn, TurnCancellation::new(), None))
        .unwrap();
    assert_eq!(messages(&events), vec![("recovered".to_owned(), None)]);
}
#[test]
fn a_tool_failure_fails_the_turn_with_its_real_reason() {
    let dir = tempfile::TempDir::new().unwrap();
    let transport = Scripted::new(vec![
        (200, sse_tool_call("call_1", "failing", "{}")),
        (
            200,
            sse_tool_call(
                "call_2",
                "send_message",
                &json!({"kind": "message", "text": "[SILENT]"}).to_string(),
            ),
        ),
    ]);
    let engine = build_engine(
        dir.path(),
        transport,
        vec![tool(
            "failing",
            |_| Err("tool store unavailable".to_owned()),
        )],
        None,
    );
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let turn = session_with(&sessions, "fail");
    let events = turn.events.clone();
    let failure = runtime()
        .block_on(engine.run_turn(turn, TurnCancellation::new(), None))
        .unwrap_err();
    assert_eq!(
        failure.message,
        "Tool \"failing\" failed: tool store unavailable"
    );
    assert!(events.since(0, 100).unwrap().iter().any(|event| matches!(
        event,
        PushEvent::TurnStatus(status) if status.state == TurnState::Failed
    )));
}
#[test]
fn a_provider_failure_retries_then_falls_back_and_reports_profile_failure() {
    let dir = tempfile::TempDir::new().unwrap();
    let config = config(true);
    let transport = Scripted::new(vec![
        (500, "upstream down".to_owned()),
        (500, "upstream down".to_owned()),
        (500, "upstream down".to_owned()),
        (
            200,
            sse_tool_call(
                "call_send",
                "send_message",
                &json!({"kind": "message", "text": "from backup"}).to_string(),
            ),
        ),
    ]);
    let requests = transport.requests.clone();
    let engine = engine_with(dir.path(), &config, transport, Vec::new(), None);
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let turn = session_with(&sessions, "hello");
    let events = turn.events.clone();
    runtime()
        .block_on(engine.run_turn(turn, TurnCancellation::new(), None))
        .unwrap();
    let requests = requests.lock().unwrap();
    let models: Vec<&str> = requests
        .iter()
        .map(|request| request["model"].as_str().unwrap())
        .collect();
    assert_eq!(models, vec!["gpt-5", "gpt-5", "gpt-5", "gpt-mini"]);
    assert!(
        requests[3]["messages"][0]["content"]
            .as_str()
            .unwrap()
            .contains("Model: openai/gpt-mini")
    );
    assert_eq!(messages(&events), vec![("from backup".to_owned(), None)]);
    let retries: Vec<String> = events
        .since(0, 100)
        .unwrap()
        .iter()
        .filter_map(|event| match event {
            PushEvent::TurnStatus(status)
                if status.state == TurnState::Running
                    && status.phase == Some(TurnPhase::Retrying) =>
            {
                status.detail.clone()
            }
            _ => None,
        })
        .collect();
    assert!(retries.contains(&"primary".to_owned()) && retries.contains(&"fallback".to_owned()));
    let transport = Scripted::new(vec![
        (401, r#"{"error":{"message":"bad key"}}"#.to_owned()),
        (401, r#"{"error":{"message":"bad key"}}"#.to_owned()),
    ]);
    let engine = engine_with(dir.path(), &config, transport, Vec::new(), None);
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let turn = session_with(&sessions, "hi");
    let events = turn.events.clone();
    let failure = runtime()
        .block_on(engine.run_turn(turn, TurnCancellation::new(), None))
        .unwrap_err();
    assert_eq!(failure.code, TurnErrorCode::Auth);
    let error = events
        .since(0, 100)
        .unwrap()
        .into_iter()
        .find_map(|event| match event {
            PushEvent::Error(error) => Some(error),
            _ => None,
        })
        .unwrap();
    assert_eq!(error.code, TurnErrorCode::Auth);
    assert_eq!(error.profile_failure, Some(true));
    assert!(!error.retryable);
    assert_eq!(
        sessions.load_transcript(LEGACY_SESSION_ID).unwrap().len(),
        1
    );
}
#[test]
fn each_kind_of_provider_failure_is_retried_as_far_as_it_can_help() {
    let dir = tempfile::TempDir::new().unwrap();
    let attempts = |failures: &[u16]| {
        let mut answers: Vec<(u16, String)> = failures
            .iter()
            .map(|status| (*status, r#"{"error":{"message":"fail"}}"#.to_owned()))
            .collect();
        let args = json!({"kind": "message", "text": "recovered"}).to_string();
        answers.push((200, sse_tool_call("call_send", "send_message", &args)));
        let transport = Scripted::new(answers);
        let requests = transport.requests.clone();
        let engine = engine_with(dir.path(), &config(true), transport, Vec::new(), None);
        let sessions = Arc::new(SessionStore::in_memory().unwrap());
        let turn = session_with(&sessions, "hello");
        runtime()
            .block_on(engine.run_turn(turn, TurnCancellation::new(), None))
            .unwrap();
        let requests = requests.lock().unwrap();
        requests
            .iter()
            .map(|request| request["model"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    assert_eq!(attempts(&[429]), ["gpt-5", "gpt-5"]);
    assert_eq!(attempts(&[500, 500]), ["gpt-5", "gpt-5", "gpt-5"]);
    assert_eq!(attempts(&[401]), ["gpt-5", "gpt-mini"]);
    assert_eq!(attempts(&[408, 408]), ["gpt-5", "gpt-5", "gpt-mini"]);
}
