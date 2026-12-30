// The running agent: a message goes through the real loop with the base tools, its tool call
// reaches the transcript, the answer is delivered as an event, and a provider failure stays
// visible with its reason instead of disappearing.
use std::collections::{BTreeMap, VecDeque};
use std::fs;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use kou::app::turn::{TurnCancellation, TurnEngine};
use kou::app::{
    CompletedTurn, LiveTurnRunner, ReviewHook, full_runner_with_env, routine_runner_with_env,
};
use kou::gateway::event_store::EventStore;
use kou::gateway::turn::{TurnRequest, TurnRunner};
use kou::llm::catalog::builtin_catalog;
use kou::llm::stream::{Transport, TransportResponse};
use kou::routine::{JobOutcome, RoutineJobDef, RoutineRunner, Schedule, define_routine_job};
use kou::session::{LEGACY_SESSION_ID, SessionStore, TranscriptMessage, TranscriptRole};
use kou::tools::base::base_tools;
use kou::tools::{Policy, PolicyOptions, ToolRegistry};
use kou_protocol::{PushEvent, TurnErrorCode, TurnState};
use serde_json::Value;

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

fn runner(workspace: &std::path::Path, transport: Scripted) -> LiveTurnRunner<Scripted> {
    let mut config = kou::config::Config::default();
    let profile = config.model_profiles.get_mut("default").unwrap();
    profile.primary.provider = "openai".to_owned();
    profile.primary.model = "gpt-5".to_owned();
    profile.fallback = None;

    let mut registry = ToolRegistry::new();
    for tool in base_tools(workspace.to_path_buf()) {
        registry.register(tool).unwrap();
    }
    LiveTurnRunner {
        transport,
        catalog: builtin_catalog(),
        model_profiles: config.model_profiles.clone(),
        default_profile: "default".to_owned(),
        registry: Arc::new(registry),
        policy: Policy::new(PolicyOptions::default()),
        system: "You are Kou".to_owned(),
        max_iterations: 5,
        env: Arc::new(|name| (name == "OPENAI_API_KEY").then(|| "sk-test".to_owned())),
        review_hook: None,
    }
}

fn request(sessions: &Arc<SessionStore>, events: &Arc<EventStore>) -> TurnRequest {
    TurnRequest {
        session_id: LEGACY_SESSION_ID.to_owned(),
        text: "read the file".to_owned(),
        user_message_id: 1,
        reply_to: None,
        todo: None,
        retry: false,
        name: None,
        resume: None,
        voice: None,
        events: events.clone(),
        sessions: sessions.clone(),
    }
}

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
}

#[test]
fn a_turn_calls_a_base_tool_replays_it_in_the_transcript_and_delivers_the_answer() {
    let dir = tempfile::TempDir::new().unwrap();
    let file = dir.path().join("note.txt");
    std::fs::write(&file, "the secret word is pineapple").unwrap();
    let arguments = serde_json::json!({"path": file.display().to_string()}).to_string();
    let transport = Scripted::new(vec![
        (200, sse_tool_call("call_1", "read", &arguments)),
        (200, sse_text("The file says pineapple.")),
    ]);
    let runner = runner(dir.path(), transport);

    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    sessions
        .append_messages(
            LEGACY_SESSION_ID,
            &[TranscriptMessage::new(
                TranscriptRole::User,
                "read the file",
            )],
        )
        .unwrap();
    let events = Arc::new(EventStore::in_memory().unwrap());
    runtime().block_on(runner.run(request(&sessions, &events)));

    let requests = runner.transport.requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert_eq!(
        requests[0]["model"], "gpt-5",
        "the provider's model id is sent, not its name"
    );
    assert_eq!(requests[0]["messages"][0]["role"], "system");
    assert_eq!(requests[1]["messages"][3]["role"], "tool");
    assert!(
        requests[1]["messages"][3]["content"]
            .as_str()
            .unwrap()
            .contains("pineapple")
    );
    drop(requests);

    let transcript = sessions.load_transcript(LEGACY_SESSION_ID).unwrap();
    let roles: Vec<String> = transcript
        .iter()
        .map(|row| row.role.as_str().to_owned())
        .collect();
    assert_eq!(roles, vec!["user", "assistant", "tool", "assistant"]);
    assert!(transcript[1].raw.is_some(), "the tool call replays exactly");
    assert_eq!(transcript[3].content, "The file says pineapple.");

    let events = events.since(0, 20).unwrap();
    assert!(events.iter().any(|event| matches!(event, PushEvent::Message(message) if message.text == "The file says pineapple.")));
    let states: Vec<TurnState> = events
        .iter()
        .filter_map(|event| match event {
            PushEvent::TurnStatus(status) => Some(status.state),
            _ => None,
        })
        .collect();
    assert_eq!(states, vec![TurnState::Running, TurnState::Done]);
}

#[test]
fn a_provider_failure_is_delivered_as_an_error_event_and_keeps_the_retry_flag() {
    let dir = tempfile::TempDir::new().unwrap();
    let transport = Scripted::new(vec![(401, r#"{"error":{"message":"bad key"}}"#.to_owned())]);
    let runner = runner(dir.path(), transport);
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    sessions
        .append_messages(
            LEGACY_SESSION_ID,
            &[TranscriptMessage::new(TranscriptRole::User, "hi")],
        )
        .unwrap();
    let events = Arc::new(EventStore::in_memory().unwrap());
    runtime().block_on(runner.run(request(&sessions, &events)));

    let events = events.since(0, 20).unwrap();
    let error = events
        .iter()
        .find_map(|event| match event {
            PushEvent::Error(error) => Some(error),
            _ => None,
        })
        .expect("an error event is emitted");
    assert_eq!(error.code, TurnErrorCode::Auth);
    assert_eq!(error.message, "bad key");
    assert!(!error.retryable);
    assert_eq!(error.user_message_id, Some(1));
    assert_eq!(
        sessions.load_transcript(LEGACY_SESSION_ID).unwrap().len(),
        1,
        "no answer was invented"
    );
}

#[test]
fn a_session_profile_selects_its_own_model_and_the_default_is_the_fallback() {
    let dir = tempfile::TempDir::new().unwrap();
    let runner = runner(dir.path(), Scripted::new(Vec::new()));
    assert_eq!(runner.model_for_session(None).unwrap(), "openai/gpt-5");
    assert_eq!(
        runner.model_for_session(Some("missing")).unwrap(),
        "openai/gpt-5"
    );

    let mut runner = runner;
    let mut config = kou::config::Config::default();
    let mut profile = config.model_profiles.get("default").unwrap().clone();
    profile.primary.provider = "openai".to_owned();
    profile.primary.model = "gpt-mini".to_owned();
    config.model_profiles.insert("work".to_owned(), profile);
    runner.model_profiles = config.model_profiles;
    assert_eq!(
        runner.model_for_session(Some("work")).unwrap(),
        "openai/gpt-mini"
    );

    let empty = LiveTurnRunner {
        model_profiles: kou::config::Config::default().model_profiles,
        ..runner
    };
    assert!(
        empty.model_for_session(None).is_err(),
        "the default profile has no model until one is chosen"
    );
}

#[test]
fn the_binary_runtime_registers_the_base_and_extra_tools() {
    let dir = tempfile::TempDir::new().unwrap();
    let config = kou::config::Config::default();
    let runner =
        LiveTurnRunner::from_config(&config, dir.path(), &dir.path().join("data")).unwrap();
    let names = runner.registry.names();
    for expected in [
        "read",
        "write",
        "edit",
        "search_files",
        "bash",
        "todo",
        "memory",
        "vault",
    ] {
        assert!(
            names.iter().any(|name| name == expected),
            "missing {expected} in {names:?}"
        );
    }
}

fn configured_model() -> kou::config::Config {
    let mut config = kou::config::Config::default();
    let profile = config.model_profiles.get_mut("default").unwrap();
    profile.primary.provider = "openai".to_owned();
    profile.primary.model = "gpt-5".to_owned();
    profile.fallback = None;
    config
}
fn test_env() -> kou::app::EnvLookup {
    Arc::new(|name| (name == "OPENAI_API_KEY").then(|| "sk-test".to_owned()))
}
#[test]
fn the_full_runtime_uses_the_complete_agent_system_prompt() {
    let dir = tempfile::TempDir::new().unwrap();
    let (cwd, data_dir) = (dir.path().join("proj"), dir.path().join("data"));
    let profile = data_dir.join("profiles").join("default");
    fs::create_dir_all(&profile).unwrap();
    fs::create_dir_all(&cwd).unwrap();
    for (name, text) in [
        ("SOUL.md", "SOUL-SENTINEL\n"),
        ("USER.md", "USER-SENTINEL\n"),
        ("MEMORY.md", "MEMORY-SENTINEL\n"),
    ] {
        fs::write(profile.join(name), text).unwrap();
    }
    fs::write(cwd.join("AGENTS.md"), "PROJECT-SENTINEL\n").unwrap();
    let mut config = configured_model();
    config.timezone = "Europe/Madrid".to_owned();
    let runner = full_runner_with_env(
        &config,
        &cwd,
        &data_dir,
        Scripted::new(Vec::new()),
        test_env(),
        None,
    )
    .unwrap();
    for expected in [
        "SOUL-SENTINEL",
        "USER-SENTINEL",
        "MEMORY-SENTINEL",
        "PROJECT-SENTINEL",
        "MEMORY (your personal notes)",
        "USER PROFILE (who the user is)",
        "This is a chat turn.",
        "Platform: push",
        "Model: openai/gpt-5",
        "Timezone: Europe/Madrid",
        "Skills directories",
        "# kou runtime environment",
    ] {
        assert!(
            runner.system.contains(expected),
            "missing {expected} in prompt"
        );
    }
    assert!(runner.system.contains("Timezone: Europe/Madrid"));
}

#[test]
fn the_full_runtime_registers_every_available_tool() {
    let dir = tempfile::TempDir::new().unwrap();
    let runner = full_runner_with_env(
        &configured_model(),
        dir.path(),
        &dir.path().join("data"),
        Scripted::new(Vec::new()),
        test_env(),
        None,
    )
    .unwrap();
    let names = runner.registry.names();
    for expected in [
        "read",
        "write",
        "edit",
        "search_files",
        "bash",
        "memory",
        "todo",
        "vault",
        "record",
        "manual",
        "manual_list",
        "manual_search",
        "manual_read",
        "manual_write",
        "manual_move",
        "manual_delete",
        "codemode",
        "delegate_task",
    ] {
        assert!(
            names.iter().any(|name| name == expected),
            "missing {expected} in {names:?}"
        );
    }
}

struct RecordingHook {
    seen: Arc<Mutex<Vec<(String, usize)>>>,
}

impl ReviewHook for RecordingHook {
    fn after_turn<'a>(
        &'a self,
        turn: &'a CompletedTurn,
    ) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        let entry = (turn.session_id.clone(), turn.turn.len());
        Box::pin(async move {
            self.seen.lock().unwrap().push(entry);
        })
    }
}

#[test]
fn the_review_hook_runs_after_a_successful_turn_but_not_after_a_failed_one() {
    let dir = tempfile::TempDir::new().unwrap();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let hook = Arc::new(RecordingHook { seen: seen.clone() });
    let transport = Scripted::new(vec![
        (200, sse_text("all good")),
        (401, r#"{"error":{"message":"bad key"}}"#.to_owned()),
    ]);
    let runner = full_runner_with_env(
        &configured_model(),
        dir.path(),
        &dir.path().join("data"),
        transport,
        test_env(),
        Some(hook),
    )
    .unwrap();
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let events = Arc::new(EventStore::in_memory().unwrap());
    let user = |text: &str| TranscriptMessage::new(TranscriptRole::User, text);
    sessions
        .append_messages(LEGACY_SESSION_ID, &[user("hello")])
        .unwrap();
    let rt = runtime();
    rt.block_on(runner.run(request(&sessions, &events)));
    {
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 1, "hook runs after a successful turn");
        assert_eq!(seen[0].0, LEGACY_SESSION_ID);
        assert!(seen[0].1 >= 2, "turn rows reach the hook");
    }
    sessions
        .append_messages(LEGACY_SESSION_ID, &[user("again")])
        .unwrap();
    rt.block_on(runner.run(request(&sessions, &events)));
    assert_eq!(
        seen.lock().unwrap().len(),
        1,
        "a failed turn does not notify the review hook"
    );
}

#[test]
fn the_routine_runner_uses_the_routine_profile_and_records_its_result() {
    let dir = tempfile::TempDir::new().unwrap();
    let (cwd, data_dir) = (dir.path().join("proj"), dir.path().join("data"));
    fs::create_dir_all(&cwd).unwrap();
    let mut config = configured_model();
    let mut work = config.model_profiles.get("default").unwrap().clone();
    work.primary.model = "gpt-mini".to_owned();
    config.model_profiles.insert("work".to_owned(), work);
    let transport = Scripted::new(vec![(200, sse_text("Routine answer"))]);
    let requests = transport.requests.clone();
    let runner = routine_runner_with_env(&config, &cwd, &data_dir, transport, test_env()).unwrap();
    let job = define_routine_job(RoutineJobDef {
        name: "digest".to_owned(),
        title: Some("Daily digest".to_owned()),
        schedule: Some(Schedule::Daily { hour: 8, minute: 0 }),
        prompt: "Review today's notes.".to_owned(),
        profile: Some("work".to_owned()),
        ..RoutineJobDef::default()
    })
    .unwrap();
    let outcome = runtime().block_on(RoutineRunner::run(&runner, job, None));
    assert!(
        matches!(outcome, JobOutcome::Success { result: Some(ref r), summary: Some(ref s) } if r == "delivered" && s == "Routine answer"),
        "unexpected routine outcome: {outcome:?}"
    );
    let requests = requests.lock().unwrap();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0]["model"], "gpt-mini");
    let messages = requests[0]["messages"].as_array().unwrap();
    assert_eq!(messages[0]["role"], "system");
    let system = messages[0]["content"].as_str().unwrap();
    assert!(system.contains("This is a routine run") && system.contains("Timezone:"));
    let user = messages.last().unwrap()["content"].as_str().unwrap();
    assert!(user.contains("Review today's notes.") && user.contains("## Assignment"));
}

#[test]
fn reloading_the_runtime_applies_changed_model_profiles_without_rebuilding_the_engine() {
    let dir = tempfile::TempDir::new().unwrap();
    let (cwd, data_dir) = (dir.path().join("proj"), dir.path().join("data"));
    fs::create_dir_all(&cwd).unwrap();
    let mut config = configured_model();
    let transport = Scripted::new(vec![(200, sse_text("Updated answer"))]);
    let requests = transport.requests.clone();
    let runner =
        full_runner_with_env(&config, &cwd, &data_dir, transport, test_env(), None).unwrap();
    let engine = TurnEngine::from_runner(runner, data_dir.clone())
        .configure_prompt(&config, &cwd, &data_dir);
    assert_eq!(
        engine.active_model_profiles()["default"].primary.model,
        "gpt-5"
    );

    config
        .model_profiles
        .get_mut("default")
        .unwrap()
        .primary
        .model = "gpt-mini".to_owned();
    config.model_profiles.insert(
        "work".to_owned(),
        config.model_profiles.get("default").unwrap().clone(),
    );
    let raw = serde_json::json!({
        "modelProfiles": kou::config::model_profiles::model_profiles_to_config(&config.model_profiles)
    });
    fs::write(cwd.join("kou.config.json"), raw.to_string()).unwrap();
    engine.reload_runtime();
    assert_eq!(
        engine.active_model_profiles()["default"].primary.model,
        "gpt-mini"
    );

    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    sessions
        .append_messages(
            LEGACY_SESSION_ID,
            &[TranscriptMessage::new(TranscriptRole::User, "hello")],
        )
        .unwrap();
    let events = Arc::new(EventStore::in_memory().unwrap());
    runtime()
        .block_on(engine.run_turn(request(&sessions, &events), TurnCancellation::new(), None))
        .unwrap();
    let seen = requests.lock().unwrap();
    assert_eq!(seen[0]["model"], "gpt-mini");
}
