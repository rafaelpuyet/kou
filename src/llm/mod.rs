//! The model layer: provider catalog, message shapes, streaming chat completions and the usage
//! ledger. The wire protocol is the OpenAI chat-completions dialect the clients' providers
//! already speak; nothing here depends on a third-party agent framework.
pub mod catalog;
mod chat_stream;
pub mod compaction;
pub mod content;
pub mod credentials;
pub mod decision_model;
pub mod fallback;
pub mod fallback_signal;
pub mod keyed_providers;
pub mod loop_bounds;
pub mod loop_main;
pub mod loop_runner;
pub mod loop_stream;
pub mod media_learning;
pub mod message_clean;
pub mod message_media;
pub mod messages;
pub mod model_media;
pub mod model_media_error;
pub mod native;
pub mod opencode_zen;
pub mod provider_fetch;
pub mod provider_kind;
pub mod provider_main;
pub mod provider_plan;
pub mod providers;
pub mod relay_session;
pub mod request_size;
pub mod responses;
pub mod resume;
mod sse;
pub mod stored;
pub mod stream;
pub mod tool_output;
mod transport;
pub mod truncation;
pub mod usage;
pub mod wire;
mod wire_responses;

pub use catalog::{
    CatalogEntry, ProviderCatalog, builtin_catalog, may_sign, resolve_model_id, split_model_id,
    with_env_headers,
};
pub use loop_runner::{
    TurnContext, TurnError, TurnEvent, TurnOutcome, TurnPhase, resolve_max_iterations, run_turn,
};
pub use messages::{
    ChatMessage, ChatRole, ContentPart, ImageUrl, ModelRequest, ModelResponse, ToolCall,
    ToolDefinition, ToolResult,
};
pub use providers::{ProviderPlan, ResolvedProvider};
pub use stream::{StreamEvent, StreamOutcome, stream_chat};
