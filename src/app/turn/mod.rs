//! The agent turn engine: context assembly, streaming attempts with fallback, tool execution,
//! delivery, compaction, checkpoints and continuation bounds.
mod attempt;
mod attempt_media;
mod checkpoint;
mod compaction;
mod context;
mod continuation;
mod delivery;
mod engine;
mod errors;
pub(crate) mod events;
mod execute;
mod execute_compaction;
mod metrics;
mod report;
mod run_chain;
mod run_helpers;
mod run_model;
mod run_state;
mod send;
mod tools;

pub use crate::llm::loop_bounds::CONTINUATION_NUDGE;
pub use checkpoint::{StoreCheckpointSink, TurnCheckpointSink, checkpoint_state};
pub use context::{
    ChosenModel, QuestionAsker, TurnCancelKind, TurnCancellation, TurnObserver, TurnOptions,
    TurnOverrides, select_model,
};
pub use continuation::{
    MAX_CONTINUATIONS, RETRY_CONTINUE_INSTRUCTION, RETRY_WORKER_INSTRUCTION,
    resolve_max_continuations,
};
pub use delivery::{
    DeliveryState, DeliveryStatus, EventStoreDelivery, TurnDelivery, default_delivery,
};
pub use engine::{
    TurnEngine, TurnReport, TurnResume, config_full_engine, full_engine, full_engine_with_env,
};
pub use errors::TurnFailure;
pub use events::{message as message_event, reaction as reaction_event};
pub(crate) use execute_compaction::NoticeCompaction;
pub use run_state::LastRequest;
