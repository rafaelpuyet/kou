// First run: requires a model, talks in the person's language, finishes into real sessions
// and resumes from the persisted transcript and finished marker.
use std::collections::VecDeque;
use std::path::Path;
use std::sync::{Arc, Mutex};

use futures_util::future::BoxFuture;
use kou::llm::messages::{ChatMessage, ToolCall, ToolFunction};
use kou::session::{LEGACY_SESSION_ID, SessionStore, TranscriptMessage, TranscriptRole};
use kou::setup::{
    PROPOSE_SESSIONS_TOOL, SETUP_SYSTEM_PROMPT, SetupAgent, SetupAgentError, SetupDownloads,
    SetupError, SetupGenerationRequest, SetupGenerationResult, SetupModels, SetupService,
    default_downloads,
};
use kou::storage::open_db;
use kou_protocol::{
    DownloadId, SetupDownload, SetupFinishRequest, SetupModelChoice, SetupRole, SetupSession,
    SetupStep,
};
use rusqlite::Connection;
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::sync::Notify;

type Answer = Result<SetupGenerationResult, SetupAgentError>;

struct Models(Mutex<Option<SetupModelChoice>>);

impl Models {
    fn new(choice: Option<SetupModelChoice>) -> Arc<Self> {
        Arc::new(Models(Mutex::new(choice)))
    }
}

impl SetupModels for Models {
    fn chosen_model(&self) -> Option<SetupModelChoice> {
        self.0.lock().unwrap().clone()
    }
}

struct Idle;

impl SetupDownloads for Idle {
    fn downloads(&self) -> Vec<SetupDownload> {
        default_downloads()
    }
}

struct Scripted {
    answers: Mutex<VecDeque<Answer>>,
    requests: Mutex<Vec<SetupGenerationRequest>>,
}

impl Scripted {
    fn new(answers: Vec<Answer>) -> Arc<Self> {
        Arc::new(Scripted {
            answers: Mutex::new(answers.into()),
            requests: Mutex::new(Vec::new()),
        })
    }
}

impl SetupAgent for Scripted {
    fn generate<'a>(&'a self, request: SetupGenerationRequest) -> BoxFuture<'a, Answer> {
        Box::pin(async move {
            self.requests.lock().unwrap().push(request);
            self.answers
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or_else(|| Err(SetupAgentError::new("no scripted reply")))
        })
    }
}

struct Waiting {
    started: Arc<Notify>,
    release: Arc<Notify>,
}

impl SetupAgent for Waiting {
    fn generate<'a>(&'a self, _request: SetupGenerationRequest) -> BoxFuture<'a, Answer> {
        Box::pin(async move {
            self.started.notify_one();
            self.release.notified().await;
            Ok(SetupGenerationResult {
                text: "Respuesta".to_owned(),
                tool_calls: Vec::new(),
            })
        })
    }
}

fn choice() -> SetupModelChoice {
    SetupModelChoice {
        provider: "openai".to_owned(),
        model: "chat-model".to_owned(),
    }
}

fn session(name: &str, context: Option<&str>) -> SetupSession {
    SetupSession {
        name: name.to_owned(),
        context: context.map(str::to_owned),
    }
}

fn ok(text: &str, proposal: Option<Value>) -> Answer {
    let tool_calls = proposal
        .map(|args| {
            vec![ToolCall {
                id: "call_1".to_owned(),
                kind: "function".to_owned(),
                function: ToolFunction {
                    name: PROPOSE_SESSIONS_TOOL.to_owned(),
                    arguments: args.to_string(),
                },
            }]
        })
        .unwrap_or_default();
    Ok(SetupGenerationResult {
        text: text.to_owned(),
        tool_calls,
    })
}

fn last_user_text(request: &SetupGenerationRequest) -> String {
    match request.messages.last().unwrap() {
        ChatMessage::User { content } => content.text(),
        other => panic!("unexpected message: {other:?}"),
    }
}

fn names(store: &SessionStore) -> Vec<String> {
    store
        .list_sessions()
        .unwrap()
        .into_iter()
        .map(|item| item.name)
        .collect()
}

fn service(
    dir: &Path,
    models: Arc<Models>,
    agent: Arc<dyn SetupAgent>,
) -> (Arc<SetupService>, Arc<SessionStore>) {
    let store = Arc::new(SessionStore::open(open_db(dir).unwrap()));
    let setup = Arc::new(SetupService::new(
        dir,
        store.clone(),
        agent,
        models,
        Arc::new(Idle),
    ));
    (setup, store)
}

#[tokio::test]
async fn setup_starts_at_model_and_advances_when_one_is_chosen() {
    let dir = TempDir::new().unwrap();
    let models = Models::new(None);
    let (setup, _) = service(dir.path(), models.clone(), Scripted::new(Vec::new()));
    let first = setup.state().unwrap();
    assert_eq!(first.step, SetupStep::Model);
    assert!(first.model.is_none() && !first.busy);
    assert!(first.messages.is_empty() && first.proposal.is_none());
    let downloads: Vec<_> = first.downloads.iter().map(|item| item.id).collect();
    assert_eq!(
        downloads,
        vec![
            DownloadId::Tts,
            DownloadId::Stt,
            DownloadId::Embedder,
            DownloadId::Reranker
        ]
    );
    assert!(matches!(
        setup.message("hola").await,
        Err(SetupError::NotReady)
    ));

    *models.0.lock().unwrap() = Some(choice());
    let second = setup.state().unwrap();
    assert_eq!(second.step, SetupStep::Sessions);
    assert_eq!(second.model, Some(choice()));
}

#[tokio::test]
async fn setup_talks_and_remembers_the_proposal_and_the_conversation() {
    let dir = TempDir::new().unwrap();
    let mut many = vec![
        json!({"name": "  Plantas  ", "context": "  Vende plantas en línea.  "}),
        json!({"name": " ", "context": "sin nombre"}),
        json!({"name": "Largo", "context": "x".repeat(4001)}),
    ];
    for index in 0..8 {
        many.push(json!({"name": format!("Tema {index}"), "context": format!("Contexto {index}")}));
    }
    let args = json!({"reason": "  Un tema para empezar.  ", "sessions": many});
    let agent = Scripted::new(vec![
        ok("Empiezo con una sesión.", Some(args)),
        ok("De nada.", None),
    ]);
    let (setup, _) = service(dir.path(), Models::new(Some(choice())), agent.clone());

    setup.message("Vendo plantas").await.unwrap();
    let state = setup.state().unwrap();
    let messages: Vec<_> = state
        .messages
        .iter()
        .map(|message| (message.role, message.text.as_str()))
        .collect();
    assert_eq!(
        messages,
        vec![
            (SetupRole::User, "Vendo plantas"),
            (SetupRole::Assistant, "Empiezo con una sesión."),
        ]
    );
    let offered = state.proposal.as_ref().unwrap();
    assert_eq!(offered.reason, "Un tema para empezar.");
    assert_eq!(
        offered.sessions.len(),
        8,
        "invalid sessions drop and the rest cap at eight"
    );
    assert_eq!(
        offered.sessions[0],
        session("Plantas", Some("Vende plantas en línea."))
    );
    assert_eq!(offered.sessions[7].name, "Tema 6");
    {
        let requests = agent.requests.lock().unwrap();
        assert_eq!(requests[0].system, SETUP_SYSTEM_PROMPT);
        assert!(
            requests[0]
                .tools
                .iter()
                .any(|tool| tool.function.name == PROPOSE_SESSIONS_TOOL)
        );
        assert_eq!(last_user_text(&requests[0]), "Vendo plantas");
    }

    setup.message("I also want orders").await.unwrap();
    let next = setup.state().unwrap();
    assert_eq!(next.messages.len(), 4);
    assert_eq!(
        next.proposal, state.proposal,
        "a reply without changes keeps the proposal"
    );
    {
        let requests = agent.requests.lock().unwrap();
        let text = last_user_text(&requests[1]);
        assert!(text.starts_with("I also want orders"));
        assert!(text.contains("<current_proposal>") && text.contains("Tema 6"));
    }

    let (resumed, _) = service(
        dir.path(),
        Models::new(Some(choice())),
        Scripted::new(Vec::new()),
    );
    let resumed_state = resumed.state().unwrap();
    assert_eq!(resumed_state.step, SetupStep::Sessions);
    assert_eq!(resumed_state.messages, next.messages);
    assert_eq!(resumed_state.proposal, next.proposal);
}

#[tokio::test]
async fn finishing_opens_the_sessions_with_their_context_and_survives_a_restart() {
    let dir = TempDir::new().unwrap();
    let (setup, store) = service(
        dir.path(),
        Models::new(Some(choice())),
        Scripted::new(Vec::new()),
    );
    let accepted = vec![
        session("Studies", Some("Prepares a biology exam in June.")),
        session("Home", None),
    ];
    let done = setup
        .finish(SetupFinishRequest {
            sessions: Some(accepted.clone()),
        })
        .unwrap();
    assert_eq!(done.state.step, SetupStep::Done);
    assert!(done.state.messages.is_empty() && done.state.proposal.is_none());
    let opened: Vec<_> = done
        .sessions
        .iter()
        .map(|item| (item.name.as_str(), item.is_default))
        .collect();
    assert_eq!(opened, vec![("Studies", true), ("Home", false)]);
    assert_eq!(names(&store), vec!["Studies", "Home"]);
    let default_id = store.default_session_id().unwrap();
    let transcript = store.load_transcript(&default_id).unwrap();
    assert_eq!(transcript.len(), 1);
    assert_eq!(transcript[0].name.as_deref(), Some("harness"));
    assert!(
        transcript[0]
            .content
            .contains("Prepares a biology exam in June.")
    );

    setup
        .finish(SetupFinishRequest {
            sessions: Some(accepted),
        })
        .unwrap();
    assert_eq!(store.list_sessions().unwrap().len(), 2);
    assert_eq!(store.load_transcript(&default_id).unwrap().len(), 1);

    let (restarted, restarted_store) =
        service(dir.path(), Models::new(None), Scripted::new(Vec::new()));
    assert_eq!(restarted.state().unwrap().step, SetupStep::Done);
    let repeated = restarted.finish(SetupFinishRequest::default()).unwrap();
    assert_eq!(repeated.state.step, SetupStep::Done);
    assert!(repeated.sessions.is_empty());
    assert_eq!(restarted_store.list_sessions().unwrap().len(), 2);
}

#[tokio::test]
async fn invalid_sessions_and_messages_are_refused_without_opening_anything() {
    let dir = TempDir::new().unwrap();
    let (setup, store) = service(
        dir.path(),
        Models::new(Some(choice())),
        Scripted::new(Vec::new()),
    );
    let invalid = vec![
        vec![session("   ", None)],
        vec![session(&"a".repeat(61), None)],
        vec![session("Bad\nname", None)],
        vec![session("Ok", Some(&"x".repeat(4001)))],
        (0..9)
            .map(|index| session(&format!("S{index}"), None))
            .collect(),
    ];
    for sessions in invalid {
        let error = setup
            .finish(SetupFinishRequest {
                sessions: Some(sessions),
            })
            .unwrap_err();
        assert!(matches!(error, SetupError::InvalidSessions), "{error}");
        assert_eq!(names(&store), vec!["Kou"]);
        assert_eq!(setup.state().unwrap().step, SetupStep::Sessions);
    }
    assert!(matches!(
        setup.message("  ").await,
        Err(SetupError::InvalidMessage)
    ));
    assert!(matches!(
        setup.message(&"x".repeat(4001)).await,
        Err(SetupError::InvalidMessage)
    ));
    assert!(setup.state().unwrap().messages.is_empty());
}

#[tokio::test]
async fn an_upgraded_installation_or_a_chat_message_is_already_done() {
    let dir = TempDir::new().unwrap();
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("fixtures")
        .join("release-0.21.0.sql");
    let db = Connection::open(dir.path().join("kou.db")).unwrap();
    db.execute_batch(&std::fs::read_to_string(fixture).unwrap())
        .unwrap();
    drop(db);
    let (setup, _) = service(dir.path(), Models::new(None), Scripted::new(Vec::new()));
    assert_eq!(setup.state().unwrap().step, SetupStep::Done);

    let chat_dir = TempDir::new().unwrap();
    let models = Models::new(None);
    let (chat, store) = service(chat_dir.path(), models.clone(), Scripted::new(Vec::new()));
    let id = store.default_session_id().unwrap();
    let routine = TranscriptMessage {
        name: Some("routine".to_owned()),
        ..TranscriptMessage::new(TranscriptRole::User, "[routine:x] Failed: no model")
    };
    store.append_messages(&id, &[routine]).unwrap();
    assert_eq!(chat.state().unwrap().step, SetupStep::Model);
    store
        .append_messages(
            &id,
            &[TranscriptMessage::new(TranscriptRole::User, "hello")],
        )
        .unwrap();
    assert_eq!(chat.state().unwrap().step, SetupStep::Done);
    *models.0.lock().unwrap() = Some(choice());
    assert_eq!(chat.state().unwrap().step, SetupStep::Done);

    let empty_dir = TempDir::new().unwrap();
    let (empty, empty_store) = service(
        empty_dir.path(),
        Models::new(None),
        Scripted::new(Vec::new()),
    );
    let finished = empty.finish(SetupFinishRequest::default()).unwrap();
    assert_eq!(finished.state.step, SetupStep::Done);
    assert!(finished.sessions.is_empty());
    assert_eq!(names(&empty_store), vec!["Kou"]);
    assert_eq!(empty_store.default_session_id().unwrap(), LEGACY_SESSION_ID);
}

#[tokio::test]
async fn an_agent_failure_keeps_the_state_intact_and_can_be_retried() {
    let dir = TempDir::new().unwrap();
    let agent = Scripted::new(vec![
        Err(SetupAgentError::new("401 unauthorized")),
        ok("Perfecto.", None),
        Ok(SetupGenerationResult::default()),
    ]);
    let (setup, _) = service(dir.path(), Models::new(Some(choice())), agent);
    let failed = setup.message("Vendo plantas").await.unwrap_err();
    assert!(matches!(failed, SetupError::Agent(_)), "{failed}");
    let state = setup.state().unwrap();
    assert!(state.messages.is_empty() && state.proposal.is_none() && !state.busy);

    setup.message("Vendo plantas").await.unwrap();
    let state = setup.state().unwrap();
    assert_eq!(state.messages.len(), 2);
    assert_eq!(state.messages[0].text, "Vendo plantas");
    assert_eq!(state.messages[1].text, "Perfecto.");

    let empty = setup.message("otra").await.unwrap_err();
    assert!(matches!(empty, SetupError::Agent(_)), "{empty}");
    let state = setup.state().unwrap();
    assert_eq!(state.messages.len(), 2, "an empty reply stores nothing");
    assert!(!state.busy);
}

#[tokio::test]
async fn a_second_message_is_refused_while_a_reply_is_in_progress() {
    let dir = TempDir::new().unwrap();
    let started = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let agent = Arc::new(Waiting {
        started: started.clone(),
        release: release.clone(),
    });
    let store = Arc::new(SessionStore::open(open_db(dir.path()).unwrap()));
    let setup = Arc::new(SetupService::new(
        dir.path(),
        store,
        agent,
        Models::new(Some(choice())),
        Arc::new(Idle),
    ));
    let running = {
        let setup = setup.clone();
        tokio::spawn(async move { setup.message("hola").await })
    };
    started.notified().await;
    assert!(setup.state().unwrap().busy);
    assert!(matches!(
        setup.message("again").await,
        Err(SetupError::Busy)
    ));
    release.notify_one();
    running.await.unwrap().unwrap();
    let state = setup.state().unwrap();
    assert!(!state.busy);
    assert_eq!(state.messages.len(), 2);
}
