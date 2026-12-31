use std::path::PathBuf;

use chrono::{DateTime, Local};

use super::journal::ActivityEntry;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DreamingNote {
    pub path: String,
    pub content: String,
}

#[derive(Debug, Clone, Default)]
pub struct DreamingSources {
    pub date: String,
    pub journal: Option<String>,
    pub activity: Vec<ActivityEntry>,
    pub notes: Vec<DreamingNote>,
    pub soul: Option<String>,
    pub user: Option<String>,
    pub memory: Option<String>,
    pub index: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DreamingState {
    Proposed,
    Open,
    Rejected,
    Applied,
    Idea,
}

impl DreamingState {
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim() {
            "proposed" => Some(DreamingState::Proposed),
            "open" => Some(DreamingState::Open),
            "rejected" => Some(DreamingState::Rejected),
            "applied" => Some(DreamingState::Applied),
            "idea" => Some(DreamingState::Idea),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            DreamingState::Proposed => "proposed",
            DreamingState::Open => "open",
            DreamingState::Rejected => "rejected",
            DreamingState::Applied => "applied",
            DreamingState::Idea => "idea",
        }
    }
}

#[derive(Debug, Clone)]
pub struct DreamingProposal {
    pub subject: String,
    pub state: DreamingState,
    /// Relative to the dreaming root; empty derives `proposal-<subject>.md` in the night folder.
    pub path: String,
    pub content: String,
}

#[derive(Debug, Clone)]
pub struct DreamingChange {
    pub path: String,
    pub content: String,
    /// Required when the target exists and its content changes.
    pub version: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct DreamingPlan {
    pub log: String,
    pub proposals: Vec<DreamingProposal>,
    pub changes: Vec<DreamingChange>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DreamingReport {
    pub date: String,
    pub journal_present: bool,
    pub activity_entries: usize,
    pub notes_read: usize,
    pub changes_applied: usize,
    pub proposals_written: usize,
    pub index_lines_added: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DreamingRunContext {
    pub date: String,
    pub draft_root: PathBuf,
    pub log_path: PathBuf,
    pub index_path: PathBuf,
    pub window_start: DateTime<Local>,
    pub window_end: DateTime<Local>,
}

impl DreamingRunContext {
    pub(super) fn data_dir_hint(&self) -> &std::path::Path {
        // `index_path` is `<dataDir>/dreaming/index.md`.
        self.index_path
            .parent()
            .and_then(std::path::Path::parent)
            .unwrap_or(std::path::Path::new("."))
    }
}
