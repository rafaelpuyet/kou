// Helpers that turn provider messages and transcript rows into prompt evidence.
use crate::session::TranscriptMessage;

pub use crate::llm::message_media::{message_text, to_transcript_message};

/// Notes left by a background run are evidence about the world, never the owner's words.
pub fn background_evidence(message: &TranscriptMessage) -> Option<String> {
    let name = message.name.as_deref()?;
    if !matches!(name, "routine" | "delegate_task" | "routine_notification") {
        return None;
    }
    Some(format!(
        "Background {name} evidence (not the owner's words):\n{}",
        crate::llm::messages::untrusted_block(&message.content)
    ))
}
