//! Official clients installed on this machine run their own loop under the harness rules.
pub mod access;
mod antigravity;
mod antigravity_client;
mod antigravity_history;
mod antigravity_home;
mod antigravity_prompt;
mod chatgpt;
mod chatgpt_history;
mod chatgpt_rpc;
mod claude;
mod claude_history;
mod claude_media;
mod claude_stream;
pub mod client;
mod event_queue;
mod grok;
mod grok_history;
mod grok_home;
pub mod parked;
mod process;
mod registry;
mod rpc;
pub mod stream;
mod tool_server;

pub use antigravity_client::{AntigravityClient, antigravity_client};
pub use chatgpt::{ChatgptClient, ChatgptOptions, chatgpt_client};
pub use chatgpt_history::{history_items, split_turn, tool_answer};
pub use claude::{ClaudeClient, ClaudeOptions, claude_client};
pub use claude_history::{claude_turns, split_turns, text};
pub use claude_media::{output_blocks, output_text};
pub use client::{
    FinishReason, NativeClient, NativeClientId, NativeEvent, NativeFailure, NativeLimits,
    NativeModel, NativeRequest, NativeSession, NativeStatus, NativeToolOutput, NativeToolResult,
    NativeUsage, native_error,
};
pub use grok::{GrokClient, GrokOptions, grok_client};
pub use registry::{official_client, official_clients, replace_clients};
