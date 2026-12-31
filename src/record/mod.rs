//! Records: sets of entities stored in SQLite with tags, typed links and search.
pub mod db;
pub mod search;
pub mod store;
pub mod tool;

pub use db::{
    MAX_TEXT, MAX_TITLE, RecordDetail, RecordItem, RecordLink, RecordSet, RecordSummary,
    RecordTodo, SaveRecordInput, SaveSetInput, SearchRecordsInput, clean_identifier, clean_name,
    clean_tags, parse_record_ref, record_ref,
};
pub use search::search_records;
pub use store::{
    get_record, get_set, link_records, list_sets, resolve_todo_record_refs, save_record, save_set,
    unlink_records,
};
pub use tool::RecordTool;

#[derive(Debug, thiserror::Error)]
pub enum RecordError {
    #[error("{0}")]
    Message(String),
    #[error(transparent)]
    Storage(#[from] crate::storage::StorageError),
    #[error(transparent)]
    Sqlite(#[from] rusqlite::Error),
}

impl RecordError {
    pub fn msg(message: impl Into<String>) -> Self {
        RecordError::Message(message.into())
    }
}
