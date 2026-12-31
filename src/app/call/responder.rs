//! Opens the agent run of a call: its first words enter the chat's queue as a turn, and what is
//! said later joins that same run through the voice channel.
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use crate::app::compose::gateway::GatewayBinding;
use crate::app::turn::{TurnCancellation, TurnEngine};
use crate::gateway::call::call_mode::{CALL_NOTE_NAME, CALL_STARTED, CallCut};
use crate::gateway::call::channel::{Speech, VOICE_NAME, VoiceChannel};
use crate::gateway::call::live_types::BoxFuture as CallFuture;
use crate::gateway::call::{CallResponder, CallTurnRequest, ReplySink};
use crate::gateway::event_store::EventStore;
use crate::gateway::turn::{TurnRequest, TurnRunner};
use crate::llm::messages::clean_spoken_text;
use crate::llm::stream::Transport;
use crate::session::{LEGACY_SESSION_ID, SessionStore, TranscriptMessage, TranscriptRole};
use crate::storage::open_db;

pub struct AgentCallResponder<T: Transport> {
    engine: Arc<TurnEngine<T>>,
    binding: GatewayBinding,
    data_dir: PathBuf,
}

impl<T: Transport> AgentCallResponder<T> {
    pub fn new(engine: Arc<TurnEngine<T>>, binding: GatewayBinding, data_dir: PathBuf) -> Self {
        AgentCallResponder {
            engine,
            binding,
            data_dir,
        }
    }
}

fn open_sessions(data_dir: &Path) -> Result<Arc<SessionStore>, String> {
    let db = open_db(data_dir).map_err(|error| error.to_string())?;
    let store = SessionStore::open(db);
    store.ensure_sessions().map_err(|error| error.to_string())?;
    Ok(Arc::new(store))
}

fn open_events(data_dir: &Path) -> Result<Arc<EventStore>, String> {
    let path = data_dir.join("push").join("queue.json");
    EventStore::open(&path)
        .map(Arc::new)
        .map_err(|error| error.to_string())
}

fn resolve_chat_session(sessions: &SessionStore, wanted: Option<&str>) -> String {
    let wanted = wanted.map(str::trim).filter(|value| !value.is_empty());
    if let Some(wanted) = wanted
        && let Ok(id) = sessions.resolve_session_id(Some(wanted))
    {
        return id;
    }
    sessions
        .default_session_id()
        .unwrap_or_else(|_| LEGACY_SESSION_ID.to_owned())
}

fn user_row(name: &str, content: &str) -> TranscriptMessage {
    let mut row = TranscriptMessage::new(TranscriptRole::User, content);
    row.name = Some(name.to_owned());
    row
}

struct Opening {
    text: String,
    note: bool,
    session: Option<String>,
    voice: Arc<VoiceChannel>,
}

async fn run_call<T: Transport + Send + Sync + 'static>(
    engine: Arc<TurnEngine<T>>,
    binding: GatewayBinding,
    data_dir: PathBuf,
    opening: Opening,
) -> Result<(), String> {
    let state = binding.state();
    let sessions = match state.as_ref().and_then(|state| state.sessions.clone()) {
        Some(store) => store,
        None => open_sessions(&data_dir)?,
    };
    let events = match binding
        .events()
        .or_else(|| state.as_ref().and_then(|state| state.events.clone()))
    {
        Some(store) => store,
        None => open_events(&data_dir)?,
    };
    let session_id = resolve_chat_session(&sessions, opening.session.as_deref());
    let name = if opening.note {
        CALL_NOTE_NAME
    } else {
        VOICE_NAME
    };
    sessions
        .append_messages(
            &session_id,
            &[
                user_row(CALL_NOTE_NAME, CALL_STARTED),
                user_row(name, &opening.text),
            ],
        )
        .map_err(|error| error.to_string())?;
    let turn = TurnRequest {
        session_id,
        text: opening.text,
        user_message_id: 0,
        reply_to: None,
        todo: None,
        retry: false,
        name: Some(name.to_owned()),
        resume: None,
        voice: Some(opening.voice),
        events,
        sessions,
    };
    match state {
        Some(state) => {
            let turns = state.push_runtime().turns().clone();
            turns.schedule(state, engine, turn).await
        }
        None => engine.run_reporting(turn, TurnCancellation::new()).await,
    }
}

/// Keeps the lines of a call that has no open channel, such as one recorded question.
struct Lines {
    sink: Arc<dyn ReplySink>,
    said: Mutex<Vec<String>>,
}

impl ReplySink for Lines {
    fn message(&self, text: &str) {
        let clean = clean_spoken_text(text, true);
        if clean.is_empty() {
            return;
        }
        self.sink.message(&clean);
        if let Ok(mut said) = self.said.lock() {
            said.push(clean);
        }
    }

    fn tool(&self, tool: &str, detail: &str) {
        self.sink.tool(tool, detail);
    }
}

impl<T: Transport + Send + Sync + 'static> CallResponder for AgentCallResponder<T> {
    fn respond(
        &self,
        request: CallTurnRequest,
        sink: Arc<dyn ReplySink>,
    ) -> CallFuture<'static, Result<String, String>> {
        let lines = Arc::new(Lines {
            sink: Arc::clone(&sink),
            said: Mutex::default(),
        });
        let single = request.voice.is_none();
        let voice = request.voice.unwrap_or_else(VoiceChannel::from_user);
        let abort = request.abort.clone();
        // Registered before the run is queued, so closing the call right away still reaches it.
        let spoken = voice.receive(Speech {
            text: request.text.clone(),
            note: request.note,
            call_id: request.call_id,
            abort: request.abort,
            sink: if single { lines.clone() } else { sink },
        });
        let opening = Opening {
            text: request.text,
            note: request.note,
            session: request.chat_session_id.or(request.session_id),
            voice: Arc::clone(&voice),
        };
        let run = run_call(
            Arc::clone(&self.engine),
            self.binding.clone(),
            self.data_dir.clone(),
            opening,
        );
        Box::pin(async move {
            let running = Arc::clone(&voice);
            tokio::spawn(async move {
                let result = run.await;
                if let Err(error) = &result {
                    crate::log_warn!("[call] turn failed: {error}");
                }
                running.finish(result);
            });
            if !single {
                return spoken.await.map(|()| String::new());
            }
            let result = tokio::select! {
                result = spoken => result,
                _ = abort.cancelled() => Err("interrupted".to_owned()),
            };
            voice.close("hangup", &CallCut::default());
            result?;
            Ok(lines
                .said
                .lock()
                .map(|said| said.join("\n"))
                .unwrap_or_default())
        })
    }
}
