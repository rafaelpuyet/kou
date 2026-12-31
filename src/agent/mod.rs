//! Agent prompt assembly, guidance, progress previews, preflight and transcript helpers.
pub mod guidance;
pub mod preflight;
pub mod prompt;
pub mod system;
pub mod tool_preview;
pub mod transcript;

pub use guidance::{
    MEMORY_BLOCK_TITLE, RUNTIME_ENVIRONMENT_END, RUNTIME_ENVIRONMENT_HEADING, USER_BLOCK_TITLE,
    build_runtime_environment, render_memory_block,
};
pub use preflight::{BackgroundCompactions, preflight_messages, system_with_summary};
pub use prompt::{TurnPrompt, TurnPromptInput, build_turn_prompt};
pub use system::{
    FrozenSystem, SystemOptions, SystemParts, build_system_prompt, get_frozen_system,
    invalidate_frozen_system,
};
pub use tool_preview::{
    ToolProgress, build_tool_preview, format_tool_progress, is_silent_tool_progress, routine_title,
    tool_emoji, tool_progress,
};
pub use transcript::{background_evidence, message_text, to_transcript_message};
