//! Setup flow: the first-run conversation that picks a model and decides the sessions.
use serde::{Deserialize, Serialize};

use crate::messages::SessionInfo;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SetupSession {
    pub name: String,
    /// What the session has to know from the start; the person can read and change it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
}

impl SetupSession {
    pub fn is_valid(&self) -> bool {
        let name = self.name.trim();
        !name.is_empty()
            && name.chars().count() <= 60
            && !name.chars().any(|c| c.is_control())
            && self
                .context
                .as_ref()
                .is_none_or(|context| context.trim().chars().count() <= 4000)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DownloadId {
    Tts,
    Stt,
    Embedder,
    Reranker,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DownloadState {
    Idle,
    Downloading,
    Ready,
    Error,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupDownload {
    pub id: DownloadId,
    pub state: DownloadState,
    /// From 0 to 1; null while the size is unknown.
    pub progress: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Its turn has not come yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queued: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SetupMessage {
    pub role: SetupRole,
    pub text: String,
    pub at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SetupRole {
    User,
    Assistant,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SetupProposal {
    /// Why it starts this way, in the person's language.
    pub reason: String,
    pub sessions: Vec<SetupSession>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SetupMessageRequest {
    pub text: String,
}

impl SetupMessageRequest {
    pub fn is_valid(&self) -> bool {
        let text = self.text.trim();
        !text.is_empty() && text.chars().count() <= 4000
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SetupStep {
    Model,
    Sessions,
    Done,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SetupModelChoice {
    pub provider: String,
    pub model: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SetupState {
    /// What is left: choose a model, decide the sessions, or nothing.
    pub step: SetupStep,
    pub model: Option<SetupModelChoice>,
    pub downloads: Vec<SetupDownload>,
    /// The conversation that decides the sessions; empty once the first run is finished.
    pub messages: Vec<SetupMessage>,
    /// The latest proposal, not created until `POST /setup/finish` accepts it.
    pub proposal: Option<SetupProposal>,
    /// A reply is being written, maybe for another device.
    pub busy: bool,
}

/// No sessions means going on with the one every installation starts with.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SetupFinishRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sessions: Option<Vec<SetupSession>>,
}

impl SetupFinishRequest {
    pub fn is_valid(&self) -> bool {
        self.sessions.as_ref().is_none_or(|sessions| {
            sessions.len() <= 8 && sessions.iter().all(SetupSession::is_valid)
        })
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SetupFinishResponse {
    pub state: SetupState,
    /// The accepted sessions, in the order they were sent.
    pub sessions: Vec<SessionInfo>,
}
