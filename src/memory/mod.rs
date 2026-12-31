//! Memory: profile files, notes, activity journal and hybrid search over Markdown files.
mod activity;
pub mod dreaming;
mod dreaming_publish;
pub mod dreaming_run;
mod dreaming_sources;
mod dreaming_types;
pub mod journal;
pub mod loader;
pub(crate) mod note_path;
mod note_types;
pub mod notes;
pub(crate) mod path_util;
pub mod search;
pub mod templates;
pub mod tool;
pub mod watchdog;

pub use activity::{ActivityReportOptions, append_activity_report};
pub use dreaming::{
    DREAMING_INDEX_MAX_LINES, DREAMING_KEEP_DAYS, close_dreaming_run, compact_dreaming_index,
    dreaming_date, dreaming_index_path, dreaming_root_for, ensure_dreaming_run,
    is_dated_dreaming_folder, prune_dreaming_drafts, verified_dreaming_root,
};
pub use dreaming_run::{close_dreaming_job_run, dreaming_run_for_job, run_dreaming_night};
pub use dreaming_types::{
    DreamingChange, DreamingNote, DreamingPlan, DreamingProposal, DreamingReport,
    DreamingRunContext, DreamingSources, DreamingState,
};
pub use journal::{
    ActivityEntry, JOURNAL_CUTOFF_HOUR, JOURNAL_CUTOFF_MINUTE, PublishJournalDayOptions,
    activity_path_for, journal_path_for, journal_window_end, latest_journal_cutoff, local_date,
    local_time, parse_activity_file, parse_journal_date, publish_journal_day, read_activity_window,
};
pub use loader::{
    LoadResult, MemoryOptions, MemorySnapshot, journal_dir_for, load_memory_snapshot,
    memory_dir_for, memory_path_for, profile_dir, soul_path_for, user_path_for,
};
pub use notes::{
    DeleteNote, Document, MemoryList, MemoryStore, MoveNote, NoteBundle, Omitted, RawNote,
    WriteNote,
};
pub use search::{
    ChunkHit, DEFAULT_EMBEDDING_DTYPE, DEFAULT_EMBEDDING_MODEL, DEFAULT_EMBEDDING_SIZE_MB,
    DEFAULT_RERANKER_DTYPE, DEFAULT_RERANKER_MODEL, DEFAULT_RERANKER_SIZE_MB, Embedder,
    EmbedderChoice, EmbedderKind, EnsureOptions, HashingEmbedder, HttpEmbedder, HttpJsonTransport,
    HttpReranker, HttpResponse, IndexResult, LiveMemoryModels, LocalModelState, LocalModelStatus,
    LocalReranker, MAX_RERANK_TOKENS, MemoryConfigSource, MemoryModelsStatus, MemoryPrepareOptions,
    MemoryProvisioner, MemoryProvisionerDeps, MemoryRoot, MemorySearchHit, MemorySearchTool,
    ModelKind, OnnxEmbedder, RerankResult, Reranker, RerankerChoice, RerankerKind,
    ResilientEmbedder, ResilientReranker, SearchInputs, SearchPaths, SearchQuery, SearchQueryInput,
    TextSection, build_configured_embedder, build_embedder, build_reranker, chunk_id, chunk_text,
    embedder_from_config, embedding_to_blob, execute_memory_search, execute_search_inputs,
    fts_search, index_memory, is_excluded_dir, open_index, parse_search_query,
    reranker_from_config, resilient_embedder_from_config, resilient_reranker, search_inputs,
    search_inputs_from_json, search_markdown, search_markdown_with_reranker, search_memory,
    search_memory_with_reranker, search_paths_for, search_terms, search_vector, select_embedder,
    split_sections,
};
pub use templates::{
    MEMORY_MAX_CHARS, MEMORY_TEMPLATE, MemoryLimits, SHIPPED_SOUL_SHA256, SOUL_MAX_CHARS,
    SOUL_TEMPLATE, USER_MAX_CHARS, USER_TEMPLATE,
};
pub use tool::{MEMORY_TOOL_DESCRIPTION, execute_memory_action, memory_tool_parameters};
pub use watchdog::{is_memory_file, scrub_memory_content, validate_memory_write};

use std::sync::{Mutex, MutexGuard};

use sha2::{Digest, Sha256};

#[derive(Debug, thiserror::Error)]
pub enum MemoryError {
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Sqlite(#[from] rusqlite::Error),
    #[error("{0}")]
    Invalid(String),
    #[error("{0}")]
    Other(String),
}

impl MemoryError {
    pub(crate) fn invalid(message: impl Into<String>) -> Self {
        MemoryError::Invalid(message.into())
    }
}

static FS_LOCK: Mutex<()> = Mutex::new(());

pub(crate) fn lock_fs() -> MutexGuard<'static, ()> {
    FS_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub(crate) fn sha256_hex(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}
