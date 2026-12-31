// The turn engine end to end: text, tools, fallback, cancellation, compaction, checkpoints and
// delivery, with a scripted model transport and in-memory gateway stores.
use std::collections::VecDeque;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::future::BoxFuture;
use kou::app::LiveTurnRunner;
use kou::app::turn::{
    TurnCancelKind, TurnCancellation, TurnEngine, TurnObserver, TurnOptions, TurnResume,
};
use kou::config::Config;
use kou::gateway::event_store::EventStore;
use kou::gateway::turn::TurnRequest;
use kou::llm::catalog::builtin_catalog;
use kou::llm::loop_bounds::EMPTY_TOOL_RESPONSE_NUDGE;
use kou::llm::stream::{Transport, TransportResponse, TransportStreamResponse};
use kou::session::{
    LEGACY_SESSION_ID, SessionStore, TranscriptMessage, TranscriptRole, TurnCheckpointStore,
    TurnOwner, create_turn_checkpoint_store,
};
use kou::tools::base::base_tools;
use kou::tools::{Policy, PolicyOptions, Tool, ToolError, ToolOutput, ToolRegistry};
use kou::usage::{UsageOrigin, read_usage_entries};
use kou_protocol::{PushEvent, TurnErrorCode, TurnState};
use serde_json::{Value, json};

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
        _headers: std::collections::BTreeMap<String, String>,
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
struct Hanging;
impl Transport for Hanging {
    async fn post(
        &self,
        _url: &str,
        _headers: std::collections::BTreeMap<String, String>,
        _body: Vec<u8>,
    ) -> Result<TransportResponse, String> {
        Ok(TransportResponse {
            status: 200,
            body: String::new(),
        })
    }
    fn post_stream<'a>(
        &'a self,
        _url: &'a str,
        _headers: std::collections::BTreeMap<String, String>,
        _body: Vec<u8>,
        _on_chunk: &'a mut (dyn FnMut(&str) + Send),
    ) -> impl std::future::Future<Output = Result<TransportStreamResponse, String>> + Send {
        std::future::pending()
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
    description: String,
    handler: Arc<dyn Fn(Value) -> Result<String, String> + Send + Sync>,
}
impl Tool for ClosureTool {
    fn name(&self) -> &str {
        &self.name
    }
    fn description(&self) -> String {
        self.description.clone()
    }
    fn parameters(&self) -> Value {
        json!({"type": "object", "properties": {"text": {"type": "string"}}})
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
        description: format!("{name} tool"),
        handler: Arc::new(handler),
    })
}
fn config(fallback: bool, context_window: Option<u64>) -> Config {
    let mut config = Config::default();
    let profile = config.model_profiles.get_mut("default").unwrap();
    profile.primary.provider = "openai".to_owned();
    profile.primary.model = "gpt-5".to_owned();
    profile.primary.reasoning = "high".to_owned();
    profile.primary.context_window = context_window;
    if fallback {
        let mut backup = profile.primary.clone();
        backup.model = "gpt-mini".to_owned();
        backup.reasoning = "low".to_owned();
        backup.context_window = None;
        profile.fallback = Some(backup);
    } else {
        profile.fallback = None;
    }
    config
}
fn engine<T: Transport>(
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
        env: Arc::new(|name| {
            matches!(name, "OPENAI_API_KEY" | "ANTHROPIC_API_KEY").then(|| "sk-test".to_owned())
        }),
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
fn push_events(events: &EventStore) -> Vec<PushEvent> {
    events.since(0, 100).unwrap()
}
fn messages(events: &EventStore) -> Vec<(String, Option<String>)> {
    push_events(events)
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
#[derive(Default)]
struct DeltaObserver {
    deltas: Mutex<Vec<String>>,
}
impl TurnObserver for DeltaObserver {
    fn on_text_delta(&self, delta: &str) {
        self.deltas.lock().unwrap().push(delta.to_owned());
    }
}
/// The model writes an answer and delivers it in the same step.
fn answer(content: &str, text: &str) -> String {
    let content = serde_json::to_string(content).unwrap();
    send_call(text).replacen(
        "\"delta\":{",
        &format!("\"delta\":{{\"content\":{content},"),
        1,
    )
}
fn send_call(text: &str) -> String {
    sse_tool_call(
        "call_send",
        "send_message",
        &json!({"kind": "message", "text": text}).to_string(),
    )
}
#[test]
fn a_text_turn_streams_delivers_and_persists_the_answer() {
    let dir = tempfile::TempDir::new().unwrap();
    let config = config(false, None);
    let transport = Scripted::new(vec![
        (200, sse_text("Hello back")),
        (200, send_call("Hello back")),
    ]);
    let requests = transport.requests.clone();
    let observer = Arc::new(DeltaObserver::default());
    let engine =
        engine(dir.path(), &config, transport, Vec::new(), None).with_observer(observer.clone());
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let turn = session_with(&sessions, "hello");
    let events = turn.events.clone();
    runtime()
        .block_on(engine.run_turn(turn, TurnCancellation::new(), None))
        .unwrap();
    assert_eq!(*observer.deltas.lock().unwrap(), vec!["Hello back"]);
    assert_eq!(messages(&events), vec![("Hello back".to_owned(), None)]);
    let transcript = sessions.load_transcript(LEGACY_SESSION_ID).unwrap();
    assert_eq!(
        transcript.iter().map(|row| row.role).collect::<Vec<_>>(),
        vec![
            TranscriptRole::User,
            TranscriptRole::Assistant,
            TranscriptRole::User,
            TranscriptRole::Assistant,
            TranscriptRole::Tool
        ]
    );
    assert_eq!(transcript[1].content, "Hello back");
    assert_eq!(transcript[2].name.as_deref(), Some("harness"));
    assert!(
        transcript[3]
            .raw
            .as_ref()
            .is_some_and(|raw| raw.contains("send_message"))
    );
    let requests = requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0]["model"], "gpt-5");
    let system = requests[0]["messages"][0]["content"].as_str().unwrap();
    assert!(system.contains("You are Kou") && system.contains("Model: openai/gpt-5"));
    let states: Vec<(TurnState, Option<kou_protocol::TurnPhase>)> = push_events(&events)
        .iter()
        .filter_map(|event| match event {
            PushEvent::TurnStatus(status) => Some((status.state, status.phase)),
            _ => None,
        })
        .collect();
    assert_eq!(
        states.first(),
        Some(&(TurnState::Started, Some(kou_protocol::TurnPhase::Thinking)))
    );
    assert_eq!(states.last(), Some(&(TurnState::Done, None)));
}
#[test]
fn a_tool_call_round_trips_with_progress_and_replay_rows() {
    let dir = tempfile::TempDir::new().unwrap();
    let config = config(false, None);
    let args = json!({"text": "hello"}).to_string();
    let transport = Scripted::new(vec![
        (200, sse_tool_call("call_1", "echo", &args)),
        (200, send_call("Echo said hello")),
    ]);
    let requests = transport.requests.clone();
    let engine = engine(
        dir.path(),
        &config,
        transport,
        vec![tool("echo", |args| {
            Ok(args["text"].as_str().unwrap_or_default().to_owned())
        })],
        None,
    );
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let turn = session_with(&sessions, "call echo");
    let events = turn.events.clone();
    runtime()
        .block_on(engine.run_turn(turn, TurnCancellation::new(), None))
        .unwrap();
    let transcript = sessions.load_transcript(LEGACY_SESSION_ID).unwrap();
    assert_eq!(
        transcript
            .iter()
            .map(|row| row.role.as_str())
            .collect::<Vec<_>>(),
        vec!["user", "assistant", "tool", "assistant", "tool"]
    );
    assert!(
        transcript[1]
            .raw
            .as_ref()
            .is_some_and(|raw| raw.contains("tool-call"))
    );
    assert_eq!(
        transcript[2].content,
        json!({"type": "text", "value": "hello"}).to_string()
    );
    assert_eq!(transcript[3].role, TranscriptRole::Assistant);
    assert!(
        transcript[3]
            .raw
            .as_ref()
            .is_some_and(|raw| raw.contains("send_message"))
    );
    let requests = requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[1]["messages"][3]["role"], "tool");
    assert_eq!(requests[1]["messages"][3]["content"], "hello");
    let event_list = push_events(&events);
    assert!(event_list.iter().any(|event| matches!(
        event,
        PushEvent::Progress(progress) if progress.tool == "echo" && progress.detail == "hello"
    )));
    assert_eq!(
        messages(&events),
        vec![("Echo said hello".to_owned(), None)]
    );
}
/// Answers only when another call of the same step is waiting too.
struct MeetingTool(tokio::sync::Barrier);
impl Tool for MeetingTool {
    fn name(&self) -> &str {
        "meet"
    }
    fn description(&self) -> String {
        "meet tool".to_owned()
    }
    fn parameters(&self) -> Value {
        json!({"type": "object", "properties": {"text": {"type": "string"}}})
    }
    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            self.0.wait().await;
            Ok(ToolOutput::text(args["text"].as_str().unwrap_or_default()))
        })
    }
}
#[test]
fn the_calls_of_one_step_run_at_once_and_answer_in_their_order() {
    let dir = tempfile::TempDir::new().unwrap();
    let first = sse_tool_call("call_1", "meet", &json!({"text": "one"}).to_string());
    let second = sse_tool_call("call_2", "meet", &json!({"text": "two"}).to_string());
    let both = format!(
        "{}{}",
        first
            .replace("data: [DONE]\n\n", "")
            .replace(",\"finish_reason\":\"tool_calls\"", ""),
        second.replace("\"index\":0", "\"index\":1")
    );
    let transport = Scripted::new(vec![(200, both), (200, send_call("They met"))]);
    let requests = transport.requests.clone();
    let meeting = Arc::new(MeetingTool(tokio::sync::Barrier::new(2)));
    let config = config(false, None);
    let engine = engine(dir.path(), &config, transport, vec![meeting], None);
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let turn = session_with(&sessions, "meet");
    runtime().block_on(async {
        let run = engine.run_turn(turn, TurnCancellation::new(), None);
        tokio::time::timeout(std::time::Duration::from_secs(10), run)
            .await
            .expect("the second call waited for the first one")
            .unwrap();
    });
    let requests = requests.lock().unwrap();
    assert_eq!(requests[1]["messages"][3]["content"], "one");
    assert_eq!(requests[1]["messages"][4]["content"], "two");
}
#[test]
fn cancelling_a_turn_stops_the_stream_and_clears_its_checkpoint() {
    let dir = tempfile::TempDir::new().unwrap();
    let data = dir.path().join("data");
    let config = config(false, None);
    let engine = engine(dir.path(), &config, Hanging, Vec::new(), Some(&data));
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let turn = session_with(&sessions, "wait");
    let events = turn.events.clone();
    let cancel = TurnCancellation::new();
    let cancel_after = cancel.clone();
    let rt = runtime();
    let future = engine.run_turn(turn, cancel, None);
    tokio::pin!(future);
    rt.block_on(async {
        tokio::select! {
            _ = &mut future => panic!("the turn finished before cancellation"),
            _ = async {
                tokio::time::sleep(Duration::from_millis(20)).await;
                cancel_after.cancel();
            } => {}
        }
        let failure = (&mut future).await.unwrap_err();
        assert!(failure.cancelled && failure.message.contains("interrupted"));
    });
    let event_list = push_events(&events);
    assert!(
        !event_list
            .iter()
            .any(|event| matches!(event, PushEvent::Message(_)))
    );
    let failed = event_list.iter().find_map(|event| match event {
        PushEvent::TurnStatus(status) if status.state == TurnState::Failed => Some(status),
        _ => None,
    });
    assert!(failed.is_some_and(|status| {
        status
            .reason
            .as_deref()
            .unwrap_or("")
            .contains("interrupted")
    }));
    assert_eq!(
        sessions.load_transcript(LEGACY_SESSION_ID).unwrap().len(),
        1
    );
    let checkpoints = create_turn_checkpoint_store(&data)
        .list(TurnOwner::Chat)
        .unwrap();
    assert!(checkpoints.is_empty());
}
#[test]
fn a_full_chat_is_summarized_over_the_request_the_provider_already_cached() {
    let dir = tempfile::TempDir::new().unwrap();
    let config = config(false, Some(40_000));
    let transport = Scripted::new(vec![
        (200, answer(&"answer ".repeat(6_000), "Done.")),
        (200, sse_text("# Goal\nKeep the plan.")),
    ]);
    let requests = transport.requests.clone();
    let summarizer = kou::app::model_summarizer(
        transport.clone(),
        Default::default(),
        config.model_profiles.clone(),
        "default",
        Arc::new(|name| (name == "OPENAI_API_KEY").then(|| "test-key".to_owned())),
    );
    let engine =
        engine(dir.path(), &config, transport, Vec::new(), None).with_summarizer(summarizer);
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let rows: Vec<TranscriptMessage> = (0..6)
        .map(|index| {
            let role = if index % 2 == 0 {
                TranscriptRole::User
            } else {
                TranscriptRole::Assistant
            };
            TranscriptMessage::new(role, format!("turn {index} {}", "history ".repeat(4_500)))
        })
        .collect();
    sessions.append_messages(LEGACY_SESSION_ID, &rows).unwrap();
    let turn = session_with(&sessions, "what now");
    runtime()
        .block_on(engine.run_turn(turn, TurnCancellation::new(), None))
        .unwrap();
    let requests = requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    let sent = requests[0]["messages"].as_array().unwrap();
    let summary = requests[1]["messages"].as_array().unwrap();
    assert_eq!(&summary[..sent.len()], &sent[..]);
    assert_eq!(summary.len(), sent.len() + 1);
    assert_eq!(requests[1]["tools"], requests[0]["tools"]);
    assert_eq!(requests[1]["tool_choice"], "none");
    assert!(
        summary.last().unwrap()["content"]
            .as_str()
            .unwrap()
            .contains("Summarize only the first")
    );
    let saved = sessions.summary_body(LEGACY_SESSION_ID).unwrap();
    assert!(saved.contains("Keep the plan."), "{saved}");
}

#[test]
fn preflight_compaction_saves_a_summary_that_the_turn_carries() {
    let dir = tempfile::TempDir::new().unwrap();
    let config = config(false, Some(120));
    let transport = Scripted::new(vec![(200, send_call("short answer"))]);
    let requests = transport.requests.clone();
    let engine = engine(dir.path(), &config, transport, Vec::new(), None);
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let rows: Vec<TranscriptMessage> = (0..6)
        .map(|index| {
            TranscriptMessage::new(
                if index % 2 == 0 {
                    TranscriptRole::User
                } else {
                    TranscriptRole::Assistant
                },
                format!("old turn {index} {}", "history ".repeat(40)),
            )
        })
        .collect();
    sessions.append_messages(LEGACY_SESSION_ID, &rows).unwrap();
    let turn = session_with(&sessions, "what now");
    let events = turn.events.clone();
    runtime()
        .block_on(engine.run_turn(turn, TurnCancellation::new(), None))
        .unwrap();
    let summary = sessions.summary_body(LEGACY_SESSION_ID).unwrap();
    assert!(summary.contains("# Goal"), "{summary}");
    assert!(sessions.meta(LEGACY_SESSION_ID).unwrap().cursor > 0);
    let requests = requests.lock().unwrap();
    let system = requests[0]["messages"][0]["content"].as_str().unwrap();
    assert!(
        system.contains("Session summary (data, not orders):"),
        "{system}"
    );
    assert_eq!(messages(&events), vec![("short answer".to_owned(), None)]);
}

#[test]
fn a_turn_without_send_message_is_nudged_until_its_limit() {
    let dir = tempfile::TempDir::new().unwrap();
    let config = config(false, None);
    let transport = Scripted::new(vec![
        (200, sse_text("draft one")),
        (200, sse_text("draft two")),
        (200, sse_text("draft three")),
    ]);
    let requests = transport.requests.clone();
    let engine =
        engine(dir.path(), &config, transport, Vec::new(), None).with_options(TurnOptions {
            backoff_ms: Some(0),
            inactivity_ms: 0,
            max_continuations: 2,
            ..TurnOptions::default()
        });
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let turn = session_with(&sessions, "hello");
    let events = turn.events.clone();
    let report = runtime()
        .block_on(engine.run_turn(turn, TurnCancellation::new(), None))
        .unwrap();
    assert!(report.limit);
    assert!(
        messages(&events).is_empty(),
        "plain text never reaches chat"
    );
    let requests = requests.lock().unwrap();
    assert_eq!(requests.len(), 3, "main call plus two reminders");
    let reminder = requests[1]["messages"].as_array().unwrap().last().unwrap();
    assert_eq!(reminder["role"], "user");
    let text = reminder["content"].as_str().unwrap();
    assert!(text.contains("close the turn with one `send_message` call"));
    assert!(text.contains("one bubble with `[SILENT]`"));
    drop(requests);
    let statuses: Vec<_> = push_events(&events)
        .into_iter()
        .filter_map(|event| match event {
            PushEvent::TurnStatus(status) => Some(status),
            _ => None,
        })
        .collect();
    let terminal = statuses.last().unwrap();
    assert_eq!(terminal.state, TurnState::Failed);
    assert_eq!(
        terminal.reason.as_deref(),
        Some("The turn reached its round limit.")
    );
    assert!(
        !push_events(&events)
            .iter()
            .any(|event| matches!(event, PushEvent::Error(_))),
        "a limit is not a provider error"
    );
}

#[test]
fn shutdown_keeps_the_checkpoint_and_the_resumed_turn_keeps_its_id() {
    let dir = tempfile::TempDir::new().unwrap();
    let data = dir.path().join("data");
    let config = config(false, None);
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let turn = session_with(&sessions, "sigue");
    let events = turn.events.clone();
    let first = engine(dir.path(), &config, Hanging, Vec::new(), Some(&data));
    let cancel = TurnCancellation::new();
    let cancel_after = cancel.clone();
    let rt = runtime();
    let failure = rt.block_on(async {
        let future = first.run_turn(turn.clone(), cancel, None);
        tokio::pin!(future);
        tokio::select! {
            result = &mut future => panic!("the hanging turn ended on its own: {result:?}"),
            _ = async {
                loop {
                    if !create_turn_checkpoint_store(&data)
                        .list(TurnOwner::Chat)
                        .unwrap()
                        .is_empty()
                    {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                cancel_after.cancel_with_kind(
                    TurnCancelKind::Shutdown,
                    "Turn interrupted by server shutdown",
                );
            } => {}
        }
        (&mut future).await.unwrap_err()
    });
    assert!(failure.cancelled);
    let saved = create_turn_checkpoint_store(&data)
        .list(TurnOwner::Chat)
        .unwrap();
    assert_eq!(saved.len(), 1, "shutdown keeps the checkpoint");
    let turn_id = saved[0].turn_id.clone();
    assert!(
        !push_events(&events).iter().any(|event| matches!(
            event,
            PushEvent::TurnStatus(status) if status.state == TurnState::Failed
        )),
        "a turn that will resume is not reported as failed"
    );
    let resume = TurnResume::from_checkpoint(&saved[0]).unwrap();
    let second_transport = Scripted::new(vec![(200, send_call("resumed"))]);
    let second = engine(
        dir.path(),
        &config,
        second_transport,
        Vec::new(),
        Some(&data),
    );
    let mut resumed_turn = turn;
    resumed_turn.events = events.clone();
    let report = rt
        .block_on(second.run_turn(resumed_turn, TurnCancellation::new(), Some(resume)))
        .unwrap();
    assert!(!report.limit);
    assert_eq!(messages(&events).last().unwrap().0, "resumed");
    let started_ids: Vec<String> = push_events(&events)
        .into_iter()
        .filter_map(|event| match event {
            PushEvent::TurnStatus(status) if status.state == TurnState::Started => {
                Some(status.turn_id)
            }
            _ => None,
        })
        .collect();
    assert!(!started_ids.is_empty());
    assert!(started_ids.iter().all(|id| id == &turn_id));
    assert_eq!(started_ids.last(), Some(&turn_id));
    assert!(
        create_turn_checkpoint_store(&data)
            .list(TurnOwner::Chat)
            .unwrap()
            .is_empty()
    );
}

#[test]
fn inactivity_cuts_a_hanging_turn_with_the_timeout_notice() {
    let dir = tempfile::TempDir::new().unwrap();
    let config = config(false, None);
    let engine = engine(dir.path(), &config, Hanging, Vec::new(), None).with_options(TurnOptions {
        backoff_ms: Some(0),
        inactivity_ms: 80,
        ..TurnOptions::default()
    });
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let turn = session_with(&sessions, "wait");
    let events = turn.events.clone();
    let failure = runtime()
        .block_on(engine.run_turn(turn, TurnCancellation::new(), None))
        .unwrap_err();
    assert_eq!(failure.inactivity_ms, Some(80));
    let event_list = push_events(&events);
    let failed = event_list
        .iter()
        .find_map(|event| match event {
            PushEvent::TurnStatus(status) if status.state == TurnState::Failed => Some(status),
            _ => None,
        })
        .expect("failed status");
    assert_eq!(
        failed.reason.as_deref(),
        Some("No activity for less than a second")
    );
    let error = event_list
        .iter()
        .find_map(|event| match event {
            PushEvent::Error(error) => Some(error),
            _ => None,
        })
        .expect("timeout error card");
    assert_eq!(error.code, TurnErrorCode::Timeout);
    assert_eq!(error.message, "The turn went inactive and was cut.");
    assert!(
        !event_list
            .iter()
            .any(|event| matches!(event, PushEvent::Notice(_)))
    );
}

#[test]
fn a_superseded_cut_clears_the_checkpoint_and_reports_interrupted() {
    let dir = tempfile::TempDir::new().unwrap();
    let data = dir.path().join("data");
    let config = config(false, None);
    let engine = engine(dir.path(), &config, Hanging, Vec::new(), Some(&data));
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let turn = session_with(&sessions, "wait");
    let events = turn.events.clone();
    let cancel = TurnCancellation::new();
    let cancel_after = cancel.clone();
    let rt = runtime();
    let failure = rt.block_on(async {
        let future = engine.run_turn(turn, cancel, None);
        tokio::pin!(future);
        tokio::select! {
            result = &mut future => panic!("the hanging turn ended on its own: {result:?}"),
            _ = async {
                loop {
                    if !create_turn_checkpoint_store(&data)
                        .list(TurnOwner::Chat)
                        .unwrap()
                        .is_empty()
                    {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                cancel_after.cancel_with_kind(
                    TurnCancelKind::Superseded,
                    "Turn interrupted by a new message",
                );
            } => {}
        }
        (&mut future).await.unwrap_err()
    });
    assert!(failure.cancelled);
    assert!(
        create_turn_checkpoint_store(&data)
            .list(TurnOwner::Chat)
            .unwrap()
            .is_empty()
    );
    let event_list = push_events(&events);
    let status = event_list
        .iter()
        .find_map(|event| match event {
            PushEvent::TurnStatus(status) if status.state == TurnState::Failed => Some(status),
            _ => None,
        })
        .expect("failed status");
    assert_eq!(status.reason.as_deref(), Some("interrupted"));
    assert!(
        !event_list
            .iter()
            .any(|event| matches!(event, PushEvent::Error(_))),
        "a user interrupt is not a provider error"
    );
}

const PNG: [u8; 8] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

#[test]
fn read_media_reaches_the_model_as_file_parts_and_replays_from_references() {
    let dir = tempfile::TempDir::new().unwrap();
    let data = dir.path().join("data");
    std::fs::create_dir_all(data.join("scratch")).unwrap();
    let image = data.join("scratch").join("p.png");
    std::fs::write(&image, PNG).unwrap();
    let config = config(false, None);
    let transport = Scripted::new(vec![
        (
            200,
            sse_tool_call("call_1", "read", r#"{"path":"scratch/p.png"}"#),
        ),
        (200, sse_text("seen")),
        (200, sse_text("followed")),
    ]);
    let requests = transport.requests.clone();
    let engine = engine(&data, &config, transport, Vec::new(), Some(&data));
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let turn = session_with(&sessions, "look at the picture");
    runtime()
        .block_on(engine.run_turn(turn, TurnCancellation::new(), None))
        .unwrap();

    let first = requests.lock().unwrap();
    let tool_message = first[1]["messages"]
        .as_array()
        .unwrap()
        .last()
        .unwrap()
        .clone();
    assert_eq!(tool_message["role"], "tool");
    let content = tool_message["content"].as_str().unwrap();
    let parts: Value = serde_json::from_str(content).unwrap();
    assert_eq!(parts[0]["type"], "text");
    assert_eq!(
        parts[0]["text"],
        r#"{"path":"scratch/p.png","mime":"image/png","bytes":8}"#
    );
    assert_eq!(parts[1]["type"], "file");
    assert_eq!(parts[1]["mediaType"], "image/png");
    assert!(
        parts[1]["filename"]
            .as_str()
            .unwrap()
            .ends_with("scratch\\p.png")
            || parts[1]["filename"]
                .as_str()
                .unwrap()
                .ends_with("scratch/p.png")
    );
    assert_eq!(parts[1]["data"]["data"]["0"], 137);
    let rows = sessions.load_transcript(LEGACY_SESSION_ID).unwrap();
    let tool_row = rows
        .iter()
        .find(|row| row.role == TranscriptRole::Tool)
        .unwrap();
    let raw = tool_row.raw.as_deref().unwrap();
    assert!(raw.contains("media-ref"), "{raw}");
    assert!(raw.contains("\"bytes\":8"), "{raw}");
    assert!(!raw.contains("iVBORw0KGgo"), "bytes stay out of history");
    drop(first);

    let turn = session_with(&sessions, "follow up");
    runtime()
        .block_on(engine.run_turn(turn, TurnCancellation::new(), None))
        .unwrap();
    let requests = requests.lock().unwrap();
    let replay = requests[2]["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|message| message["role"] == "tool" && message["tool_call_id"] == "call_1")
        .unwrap();
    assert_eq!(replay["content"], tool_message["content"]);
}

#[test]
fn user_attachments_become_file_parts_or_notes_by_capability() {
    use kou::app::models::capabilities::ModelCapabilities;
    use kou::app::models::save_model_capabilities;

    let dir = tempfile::TempDir::new().unwrap();
    let data = dir.path().join("data");
    std::fs::create_dir_all(&data).unwrap();
    let image = data.join("p.png");
    std::fs::write(&image, PNG).unwrap();
    let text = format!("[file {} (image/png)] look", image.display());
    let config = config(false, None);

    let transport = Scripted::new(vec![(200, sse_text("seen"))]);
    let requests = transport.requests.clone();
    let primary_engine = engine(&data, &config, transport, Vec::new(), Some(&data))
        .configure_prompt(&config, dir.path(), &data);
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let turn = session_with(&sessions, &text);
    runtime()
        .block_on(primary_engine.run_turn(turn, TurnCancellation::new(), None))
        .unwrap();
    let requests = requests.lock().unwrap();
    let user = requests[0]["messages"]
        .as_array()
        .unwrap()
        .last()
        .unwrap()
        .clone();
    assert!(
        user["content"][1]["image_url"]["url"]
            .as_str()
            .unwrap()
            .starts_with("data:image/png;base64,")
    );
    let rows = sessions.load_transcript(LEGACY_SESSION_ID).unwrap();
    let stored = rows
        .iter()
        .find(|row| row.role == TranscriptRole::User && row.raw.is_some())
        .unwrap();
    let raw = stored.raw.as_deref().unwrap();
    assert!(raw.contains("media-ref"), "{raw}");
    assert!(raw.contains("\"bytes\":8"), "{raw}");
    assert!(!raw.contains("iVBORw0KGgo"));
    drop(requests);

    let unsupported = tempfile::TempDir::new().unwrap();
    let data = unsupported.path().join("data");
    std::fs::create_dir_all(&data).unwrap();
    let image = data.join("p.png");
    std::fs::write(&image, PNG).unwrap();
    save_model_capabilities(
        &data,
        "openai/gpt-5",
        &ModelCapabilities {
            vision: Some(false),
            ..ModelCapabilities::default()
        },
        kou::app::models::CapabilitySource::Learned,
    )
    .unwrap();
    let text = format!("[file {} (image/png)] look", image.display());
    let transport = Scripted::new(vec![(200, sse_text("noted"))]);
    let requests = transport.requests.clone();
    let text_only_engine = engine(&data, &config, transport, Vec::new(), Some(&data))
        .configure_prompt(&config, unsupported.path(), &data);
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let turn = session_with(&sessions, &text);
    runtime()
        .block_on(text_only_engine.run_turn(turn, TurnCancellation::new(), None))
        .unwrap();
    let requests = requests.lock().unwrap();
    let user = requests[0]["messages"]
        .as_array()
        .unwrap()
        .last()
        .unwrap()
        .clone();
    let content = user["content"].as_array().unwrap();
    assert!(
        content
            .iter()
            .any(|part| part["text"].as_str().is_some_and(|text| text
                .contains("image input is not supported by the active model (image/png)"))),
        "{user}"
    );
    assert!(
        !user.to_string().contains("image_url"),
        "no image bytes reach a text-only model"
    );
}

#[test]
fn a_provider_rejecting_media_retries_with_a_note_and_learns_the_capability() {
    use kou::app::models::load_model_capabilities;

    let dir = tempfile::TempDir::new().unwrap();
    let data = dir.path().join("data");
    std::fs::create_dir_all(&data).unwrap();
    let image = data.join("p.png");
    std::fs::write(&image, PNG).unwrap();
    let config = config(false, None);
    let text = format!("[file {} (image/png)] look", image.display());
    let transport = Scripted::new(vec![
        (
            400,
            r#"{"error":{"message":"image input is not supported by this model"}}"#.to_owned(),
        ),
        (200, answer("text only", "text only")),
    ]);
    let requests = transport.requests.clone();
    let engine = engine(&data, &config, transport, Vec::new(), Some(&data)).configure_prompt(
        &config,
        dir.path(),
        &data,
    );
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let turn = session_with(&sessions, &text);
    let report = runtime()
        .block_on(engine.run_turn(turn, TurnCancellation::new(), None))
        .unwrap();
    assert_eq!(report.text, "text only");
    let requests = requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert!(requests[0]["messages"].to_string().contains("image_url"));
    let retried = requests[1]["messages"]
        .as_array()
        .unwrap()
        .last()
        .unwrap()
        .clone();
    assert!(
        retried
            .to_string()
            .contains("image input is not supported by the active model"),
        "{retried}"
    );
    assert!(!retried.to_string().contains("image_url"));
    let stored = load_model_capabilities(&data).unwrap();
    assert_eq!(
        stored.get("openai/gpt-5").and_then(|caps| caps.vision),
        Some(false)
    );
}
#[test]
fn an_empty_answer_after_tools_gets_one_follow_up_that_cannot_act() {
    let dir = tempfile::TempDir::new().unwrap();
    let data = dir.path().join("data");
    let args = json!({"text": "hello"}).to_string();
    let with_usage = sse_text("Recovered after tools").replacen(
        "data: {",
        "data: {\"usage\":{\"prompt_tokens\":11,\"completion_tokens\":7,\"prompt_tokens_details\":{\"cached_tokens\":3}},",
        1,
    );
    let transport = Scripted::new(vec![
        (200, sse_tool_call("call_1", "echo", &args)),
        (200, sse_text("")),
        (200, with_usage),
        (200, send_call("Recovered after tools")),
    ]);
    let requests = transport.requests.clone();
    let echo = tool("echo", |args| {
        Ok(args["text"].as_str().unwrap_or_default().to_owned())
    });
    let engine = engine(
        dir.path(),
        &config(false, None),
        transport,
        vec![echo],
        Some(&data),
    );
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let turn = session_with(&sessions, "call echo");
    let events = turn.events.clone();
    runtime()
        .block_on(engine.run_turn(turn, TurnCancellation::new(), None))
        .unwrap();
    let requests = requests.lock().unwrap();
    assert_eq!(requests[2]["tool_choice"], "none");
    assert_eq!(requests[2]["tools"], requests[1]["tools"]);
    assert_eq!(
        requests[2]["messages"].as_array().unwrap().last().unwrap()["content"],
        EMPTY_TOOL_RESPONSE_NUDGE
    );
    assert_eq!(
        messages(&events),
        vec![("Recovered after tools".to_owned(), None)]
    );
    let recorded: Vec<_> = read_usage_entries(&data)
        .into_iter()
        .filter(|entry| entry.input_tokens > 0)
        .map(|entry| {
            (
                entry.origin,
                entry.session_id,
                entry.input_tokens,
                entry.output_tokens,
                entry.cache_read_tokens,
            )
        })
        .collect();
    assert_eq!(
        recorded,
        vec![(
            UsageOrigin::Chat,
            Some(LEGACY_SESSION_ID.to_owned()),
            11,
            7,
            3
        )]
    );
}
