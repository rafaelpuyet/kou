// Widget views delivered by chat turns and routines, and the existing routine text notice.
#[path = "gateway_support.rs"]
mod support;

use std::collections::{BTreeMap, VecDeque};
use std::fs;
use std::sync::{Arc, Mutex};

use axum::http::StatusCode;
use kou::app::{ComposeOptions, ComposedRuntime, bootstrap_app_with, compose_with_transport};
use kou::config::Config;
use kou::gateway::turn::TurnRequest;
use kou::llm::stream::{Transport, TransportResponse};
use kou::routine::{
    RoutineJobDef, RoutineScheduler, RoutineView, Schedule, ViewFormat, define_routine_job,
    save_routine_jobs,
};
use kou_protocol::{PushEvent, ViewFormat as ProtocolViewFormat};
use serde_json::{Value, json};
use tempfile::TempDir;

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

fn configured() -> Config {
    let mut config = Config::default();
    let profile = config.model_profiles.get_mut("default").unwrap();
    profile.primary.provider = "openai".to_owned();
    profile.primary.model = "gpt-5".to_owned();
    profile.fallback = None;
    config
}

fn test_env() -> kou::app::EnvLookup {
    Arc::new(|name| (name == "OPENAI_API_KEY").then(|| "sk-test".to_owned()))
}

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
}

fn base(
    dir: &TempDir,
    transport: Scripted,
) -> (ComposedRuntime<Scripted>, tokio::runtime::Runtime) {
    let cwd = dir.path().join("project");
    fs::create_dir_all(&cwd).unwrap();
    let base = Arc::new(bootstrap_app_with(&cwd, configured(), &BTreeMap::new()).unwrap());
    let rt = runtime();
    let composed = rt
        .block_on(compose_with_transport(
            base,
            transport,
            ComposeOptions {
                env: Some(test_env()),
                ..ComposeOptions::default()
            },
        ))
        .unwrap();
    (composed, rt)
}

fn is_uuid_v4(value: &str) -> bool {
    let parts: Vec<&str> = value.split('-').collect();
    parts.len() == 5
        && parts.iter().zip([8, 4, 4, 4, 12]).all(|(part, len)| {
            part.len() == len && part.chars().all(|character| character.is_ascii_hexdigit())
        })
        && parts[2].starts_with('4')
        && matches!(parts[3].as_bytes()[0], b'8' | b'9' | b'a' | b'b')
}

#[test]
fn chat_widget_emits_view_event_and_history_exposes_it() {
    let dir = TempDir::new().unwrap();
    let args = json!({"title": "Weekly report", "brief": "Show the total: 42"}).to_string();
    let transport = Scripted::new(vec![
        (200, sse_tool_call("call_widget", "widget", &args)),
        (200, sse_text("<div class=\"card\">42</div>")),
        (
            200,
            sse_tool_call(
                "call_send",
                "send_message",
                &json!({"kind": "message", "text": "Here is the widget."}).to_string(),
            ),
        ),
    ]);
    let requests = transport.requests.clone();
    let (composed, rt) = base(&dir, transport);
    let rig = support::new_rig(None, None);
    composed.bind_gateway(&rig.state);
    let turn = TurnRequest {
        session_id: "kou".to_owned(),
        text: "Show me the weekly report".to_owned(),
        user_message_id: 1,
        reply_to: None,
        todo: None,
        retry: false,
        name: None,
        resume: None,
        voice: None,
        events: rig.events.clone(),
        sessions: rig.sessions.clone(),
    };
    let runner = composed.turn_runner();
    rt.block_on(runner.run(turn));
    assert_eq!(requests.lock().unwrap().len(), 3);

    let events = rig.events.since(0, 100).unwrap();
    let view = events
        .iter()
        .find_map(|event| match event {
            PushEvent::View(view) => Some(view.clone()),
            _ => None,
        })
        .unwrap_or_else(|| panic!("no view event in {events:?}"));
    assert_eq!(view.session_id.as_deref(), Some("kou"));
    assert_eq!(view.title, "Weekly report");
    assert_eq!(view.code, "<!--own-card--><div class=\"card\">42</div>");
    assert_eq!(view.format, ProtocolViewFormat::Html);
    assert!(is_uuid_v4(&view.view_id), "{}", view.view_id);

    let (status, history) = rt.block_on(support::call(
        rig.state.clone(),
        "GET",
        "/history",
        Some(&rig.token),
        "",
    ));
    assert_eq!(status, StatusCode::OK, "{history}");
    let row = history["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["kind"] == "view")
        .unwrap_or_else(|| panic!("no view in history: {history}"));
    assert_eq!(row["id"], view.id);
    assert_eq!(row["viewId"], view.view_id);
    assert_eq!(row["title"], "Weekly report");
    assert_eq!(row["code"], view.code);
    assert_eq!(row["format"], "html");
}

#[test]
fn routine_view_emits_view_event_and_text_notice_keeps_its_delivery() {
    let dir = TempDir::new().unwrap();
    let (composed, rt) = base(&dir, Scripted::new(Vec::new()));
    let rig = support::new_rig(None, None);
    composed.bind_gateway(&rig.state);
    let data_dir = composed.base.data_dir.clone();
    let schedule = || Schedule::Once {
        run_at: "2099-01-01T12:00:00Z".to_owned(),
    };
    let view_job = define_routine_job(RoutineJobDef {
        name: "upcoming".to_owned(),
        title: Some("Upcoming".to_owned()),
        schedule: Some(schedule()),
        view: Some(RoutineView {
            title: "Upcoming".to_owned(),
            code: "<div class=\"plan\">Plan</div>".to_owned(),
            format: ViewFormat::Html,
        }),
        session_id: Some("kou".to_owned()),
        ..RoutineJobDef::default()
    })
    .unwrap();
    let text_job = define_routine_job(RoutineJobDef {
        name: "prepared".to_owned(),
        title: Some("Prepared".to_owned()),
        schedule: Some(schedule()),
        message: Some("Prepared text.".to_owned()),
        session_id: Some("kou".to_owned()),
        ..RoutineJobDef::default()
    })
    .unwrap();
    save_routine_jobs(&data_dir, &[view_job.clone(), text_job.clone()]).unwrap();
    let mut scheduler = RoutineScheduler::new(data_dir, composed.routine.runner.clone());
    scheduler.sync(&[view_job, text_job]);
    scheduler.start();

    let view_outcome = rt.block_on(scheduler.run_now("upcoming")).unwrap();
    assert!(view_outcome.ok, "routine failed: {:?}", view_outcome.error);
    assert_eq!(view_outcome.result.as_deref(), Some("delivered"));
    let text_outcome = rt.block_on(scheduler.run_now("prepared")).unwrap();
    assert!(text_outcome.ok, "routine failed: {:?}", text_outcome.error);
    assert_eq!(text_outcome.result.as_deref(), Some("delivered"));

    let events = rig.events.since(0, 100).unwrap();
    let view = events
        .iter()
        .find_map(|event| match event {
            PushEvent::View(view) => Some(view.clone()),
            _ => None,
        })
        .unwrap_or_else(|| panic!("no routine view in {events:?}"));
    assert_eq!(view.session_id.as_deref(), Some("kou"));
    assert_eq!(view.title, "Upcoming");
    assert_eq!(view.code, "<div class=\"plan\">Plan</div>");
    assert_eq!(view.format, ProtocolViewFormat::Html);
    assert!(is_uuid_v4(&view.view_id), "{}", view.view_id);
    assert!(
        !events.iter().any(
            |event| matches!(event, PushEvent::Notice(notice) if notice.text.contains("Plan"))
        ),
        "the widget must not become a notice: {events:?}"
    );
    let notices: Vec<_> = events
        .iter()
        .filter_map(|event| match event {
            PushEvent::Notice(notice) if notice.text == "Prepared text." => Some(notice),
            _ => None,
        })
        .collect();
    assert_eq!(
        notices.len(),
        1,
        "the text delivery must not duplicate: {events:?}"
    );
    assert_eq!(notices[0].session_id.as_deref(), Some("kou"));
    assert!(rig.sessions.last_notice_at("kou").unwrap().is_some());
}
