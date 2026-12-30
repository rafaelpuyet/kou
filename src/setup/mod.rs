//! First-run setup: choosing a model, the short conversation that proposes sessions, and
//! finishing it by opening the accepted sessions with their context.
mod agent;
mod service;
mod store;

pub use agent::{
    PROPOSE_SESSIONS_TOOL, REPLY_TIMEOUT, SETUP_SYSTEM_PROMPT, SetupAgent, SetupAgentError,
    SetupGenerationRequest, SetupGenerationResult, propose_sessions_tool,
};
pub use service::{SetupDownloads, SetupModels, SetupService, default_downloads};
pub use store::{PROPOSAL_NAME, SETUP_AGENT, SetupChat, read_setup_chat, setup_finished};

#[derive(Debug, thiserror::Error)]
pub enum SetupError {
    #[error("invalid_message")]
    InvalidMessage,
    #[error("not_ready")]
    NotReady,
    #[error("busy")]
    Busy,
    #[error("invalid_sessions")]
    InvalidSessions,
    #[error(transparent)]
    Agent(#[from] SetupAgentError),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error(transparent)]
    Session(#[from] crate::session::SessionError),
    #[error(transparent)]
    Storage(#[from] crate::storage::StorageError),
}
