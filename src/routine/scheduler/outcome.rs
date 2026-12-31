use chrono::{DateTime, Local};
use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JobOutcome {
    Success {
        result: Option<String>,
        summary: Option<String>,
    },
    Skipped {
        reason: String,
    },
    Failed {
        failure_kind: String,
        error: String,
        summary: Option<String>,
        exhausted: bool,
    },
}

impl JobOutcome {
    pub fn success() -> Self {
        Self::Success {
            result: None,
            summary: None,
        }
    }

    pub fn delivered(summary: impl Into<String>) -> Self {
        Self::Success {
            result: Some("delivered".to_owned()),
            summary: Some(summary.into()),
        }
    }

    pub fn skipped(reason: impl Into<String>) -> Self {
        Self::Skipped {
            reason: reason.into(),
        }
    }

    pub fn runtime_error(error: impl Into<String>) -> Self {
        Self::Failed {
            failure_kind: "runtime".to_owned(),
            error: error.into(),
            summary: None,
            exhausted: false,
        }
    }

    pub fn task_failed(error: impl Into<String>) -> Self {
        Self::Failed {
            failure_kind: "task".to_owned(),
            error: error.into(),
            summary: None,
            exhausted: false,
        }
    }

    pub fn with_exhausted(mut self) -> Self {
        if let Self::Failed { exhausted, .. } = &mut self {
            *exhausted = true;
        }
        self
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobStatus {
    pub name: String,
    pub running: bool,
    pub runs: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_run: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_ok: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_run_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunOutcome {
    pub name: String,
    pub skipped: bool,
    pub ok: bool,
    pub skip_reason: Option<String>,
    pub failure_kind: Option<String>,
    pub error: Option<String>,
    pub result: Option<String>,
    pub summary: Option<String>,
    pub scheduled_at: Option<DateTime<Local>>,
}

impl RunOutcome {
    pub(super) fn skipped(name: &str) -> Self {
        Self {
            name: name.to_owned(),
            skipped: true,
            ok: false,
            skip_reason: None,
            failure_kind: None,
            error: None,
            result: None,
            summary: None,
            scheduled_at: None,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TickReport {
    pub locked: bool,
    pub outcomes: Vec<RunOutcome>,
}
