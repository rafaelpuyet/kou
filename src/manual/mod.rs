//! Manual: the owner's product documentation stored as Markdown files with front matter.
mod commands;
mod input;
mod ranking;
mod rules;
mod schemas;
pub mod search;
pub mod store;
pub mod tools;

pub use rules::{conflicting_manual_id, cycle_through, write_reasons};
pub use search::{ManualCard, SearchInput, manual_search, search_inputs};
pub use store::{
    Closure, DEPTH_LIMIT, ManualDoc, Omitted, closure, load_docs, manual_dir, parse_doc, referrers,
    remove_doc, render, save_doc, segments, serialize_doc,
};
pub use tools::{
    ManualContext, ManualTool, ManualVerbTool, create_manual_tool, create_manual_tools,
    register_manual_tools,
};

#[derive(Debug, thiserror::Error)]
pub enum ManualError {
    #[error("{0}")]
    Message(String),
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Memory(#[from] crate::memory::MemoryError),
}

impl ManualError {
    pub fn msg(message: impl Into<String>) -> Self {
        ManualError::Message(message.into())
    }
}
