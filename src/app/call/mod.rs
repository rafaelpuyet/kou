//! Live call integration for the composed runtime: agent turns, voice adapters and summaries.
mod responder;
mod summary;
mod voice;

pub use responder::AgentCallResponder;
pub use summary::{persist_call_summary, restore_call_history};
pub use voice::{ConfiguredCallSpeaker, ConfiguredCallTranscriber};
