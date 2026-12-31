//! The setup service: state read from the installation, the busy-guarded conversation and
//! finishing into real sessions.
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use kou_protocol::{
    DownloadId, DownloadState, SetupDownload, SetupFinishRequest, SetupFinishResponse,
    SetupMessageRequest, SetupModelChoice, SetupRole, SetupState, SetupStep,
};

use super::SetupError;
use super::agent::{
    REPLY_TIMEOUT, SETUP_SYSTEM_PROMPT, SetupAgent, SetupAgentError, SetupGenerationRequest,
    proposal_from_tool_calls, propose_sessions_tool,
};
use super::store::{
    PROPOSAL_NAME, SETUP_AGENT, finish_setup, now_iso, read_setup_chat, setup_finished,
    transcript_message,
};
use crate::llm::messages::ChatMessage;
use crate::session::{SessionStore, TranscriptRole};

/// The usable default model of the installation, if any.
pub trait SetupModels: Send + Sync {
    fn chosen_model(&self) -> Option<SetupModelChoice>;
}

/// The current download state of the local voice and memory models, in download order.
pub trait SetupDownloads: Send + Sync {
    fn downloads(&self) -> Vec<SetupDownload>;
}

pub fn default_downloads() -> Vec<SetupDownload> {
    [
        DownloadId::Tts,
        DownloadId::Stt,
        DownloadId::Embedder,
        DownloadId::Reranker,
    ]
    .into_iter()
    .map(|id| SetupDownload {
        id,
        state: DownloadState::Idle,
        progress: None,
        model: None,
        queued: None,
        error: None,
    })
    .collect()
}

pub struct SetupService {
    data_dir: PathBuf,
    sessions: Arc<SessionStore>,
    agent: Arc<dyn SetupAgent>,
    models: Arc<dyn SetupModels>,
    downloads: Arc<dyn SetupDownloads>,
    busy: AtomicBool,
}

struct BusyGuard<'a>(&'a AtomicBool);

impl Drop for BusyGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

impl SetupService {
    pub fn new(
        data_dir: impl Into<PathBuf>,
        sessions: Arc<SessionStore>,
        agent: Arc<dyn SetupAgent>,
        models: Arc<dyn SetupModels>,
        downloads: Arc<dyn SetupDownloads>,
    ) -> Self {
        SetupService {
            data_dir: data_dir.into(),
            sessions,
            agent,
            models,
            downloads,
            busy: AtomicBool::new(false),
        }
    }

    pub fn state(&self) -> Result<SetupState, SetupError> {
        let model = self.models.chosen_model();
        let done = setup_finished(&self.data_dir)?;
        let step = if done {
            SetupStep::Done
        } else if model.is_none() {
            SetupStep::Model
        } else {
            SetupStep::Sessions
        };
        let (messages, proposal) = if done {
            (Vec::new(), None)
        } else {
            let chat = read_setup_chat(&self.sessions)?;
            (chat.messages, chat.proposal)
        };
        Ok(SetupState {
            step,
            model,
            downloads: self.downloads.downloads(),
            messages,
            proposal,
            busy: self.busy.load(Ordering::Acquire),
        })
    }

    /// Answers one message during the sessions step. Only one reply runs at a time, and a
    /// failed one stores nothing so the same text can be sent again.
    pub async fn message(&self, text: &str) -> Result<(), SetupError> {
        let request = SetupMessageRequest {
            text: text.to_owned(),
        };
        if !request.is_valid() {
            return Err(SetupError::InvalidMessage);
        }
        if self.state()?.step != SetupStep::Sessions {
            return Err(SetupError::NotReady);
        }
        if self
            .busy
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return Err(SetupError::Busy);
        }
        let _guard = BusyGuard(&self.busy);
        self.reply_and_store(request.text.trim()).await
    }

    /// Accepts the proposed sessions (none keeps the initial one), opens them and marks the
    /// first run over.
    pub fn finish(&self, request: SetupFinishRequest) -> Result<SetupFinishResponse, SetupError> {
        if !request.is_valid() {
            return Err(SetupError::InvalidSessions);
        }
        let accepted = request.sessions.unwrap_or_default();
        let sessions = finish_setup(&self.data_dir, &self.sessions, &accepted)?;
        let state = self.state()?;
        Ok(SetupFinishResponse { state, sessions })
    }

    async fn reply_and_store(&self, text: &str) -> Result<(), SetupError> {
        let chat = read_setup_chat(&self.sessions)?;
        let sent_at = now_iso();
        let current = match &chat.proposal {
            Some(proposal) => format!(
                "\n\n<current_proposal>{}</current_proposal>",
                serde_json::to_string(&proposal.sessions)?
            ),
            None => String::new(),
        };
        let mut messages: Vec<ChatMessage> = chat
            .messages
            .iter()
            .map(|message| match message.role {
                SetupRole::User => ChatMessage::user(message.text.clone()),
                SetupRole::Assistant => ChatMessage::Assistant {
                    content: Some(message.text.clone()),
                    tool_calls: None,
                    reasoning_content: None,
                },
            })
            .collect();
        messages.push(ChatMessage::user(format!("{text}{current}")));
        let request = SetupGenerationRequest {
            system: SETUP_SYSTEM_PROMPT.to_owned(),
            messages,
            tools: vec![propose_sessions_tool()],
        };
        let generated =
            match tokio::time::timeout(REPLY_TIMEOUT, self.agent.generate(request)).await {
                Ok(result) => result?,
                Err(_) => return Err(SetupAgentError::new("the provider timed out").into()),
            };
        let proposed = proposal_from_tool_calls(&generated.tool_calls);
        let trimmed = generated.text.trim();
        let reply = if trimmed.is_empty() {
            proposed
                .as_ref()
                .map(|proposal| proposal.reason.clone())
                .unwrap_or_default()
        } else {
            trimmed.to_owned()
        };
        if reply.is_empty() {
            return Err(SetupAgentError::new("the provider replied empty").into());
        }
        let at = now_iso();
        let mut rows = vec![
            transcript_message(TranscriptRole::User, text, None, Some(&sent_at)),
            transcript_message(TranscriptRole::Assistant, &reply, None, Some(&at)),
        ];
        if let Some(proposal) = &proposed {
            rows.push(transcript_message(
                TranscriptRole::Assistant,
                &serde_json::to_string(proposal)?,
                Some(PROPOSAL_NAME),
                Some(&at),
            ));
        }
        self.sessions.append_messages(SETUP_AGENT, &rows)?;
        Ok(())
    }
}
