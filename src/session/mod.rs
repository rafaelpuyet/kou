mod bpe;
pub mod chat_search;
pub mod compaction;
pub mod context_window;
pub mod conversation;
mod conversation_history;
mod conversation_tools;
mod facade;
pub mod forks;
pub mod search;
mod store;
pub mod summary;
pub mod token_estimate;
mod transcript;
mod turn_checkpoint_state;
pub mod turn_checkpoints;
mod types;

pub use chat_search::{ChatSearchInput, search_chat};
pub use compaction::{
    CompactResult, CompactSkipReason, MAX_SUMMARY_CHARS, PreflightDeps, PreflightResult,
    preflight_compaction, tail_start_by_tokens, token_tail_budget,
};
pub use context_window::{
    DEFAULT_CONTEXT_WINDOW, WindowOptions, compaction_limit, compaction_limit_with, healthy_window,
    normalize_window, resolve_context_window,
};
pub use conversation::{
    Attachment, AudioAttachment, ConversationEntry, UserAttachments, UserAudio, media_type,
    read_user_attachment, read_user_attachments, read_user_audio,
};
pub use conversation_history::{read_conversation, read_conversation_from_connection};
pub use facade::Session;
pub use forks::{
    FORK_TIMEOUT_DEFAULT_MS, FORK_TIMEOUT_MAX_MS, FORK_TIMEOUT_MIN_MS, ForkResult,
    ForkTimeoutError, UNATTENDED_SILENCE_MS, clamp_fork_timeout, fork_chain, fork_session,
    local_date, session_parent, to_model_messages,
};
pub use search::{SessionSearchResult, search_transcript};
pub use store::SessionStore;
pub use summary::{
    SUMMARY_SECTIONS, Summarizer, SummaryContext, SummaryReplay, build_checkpoint_instruction,
    build_compaction_instruction, build_structured_summary, is_truncated_summary,
};
pub use token_estimate::{
    EstimableMessage, estimate_messages_tokens, estimate_model_tokens, estimate_tokens,
    estimate_tokens_opt, estimate_tools_tokens,
};
pub use turn_checkpoints::{
    SavedCall, SqliteTurnCheckpointStore, TurnCheckpoint, TurnCheckpointController,
    TurnCheckpointStore, TurnDeliveryFlags, TurnOwner, TurnTodo, active_turn_ids,
    clear_turn_checkpoint, create_turn_checkpoint_store, load_subagent_checkpoint,
};
pub use types::{
    DEFAULT_SESSION_NAME, LEGACY_SESSION_ID, SessionError, SessionErrorCode, SessionMeta,
    TranscriptMessage, TranscriptRole,
};
