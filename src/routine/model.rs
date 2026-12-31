use serde::{Deserialize, Serialize};

use super::schedule::Schedule;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ViewFormat {
    Html,
    Svg,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RoutineView {
    pub title: String,
    pub code: String,
    pub format: ViewFormat,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutineNotifications {
    pub script_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime: Option<String>,
    pub interval_ms: i64,
    pub prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cooldown_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_wait_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutinePathRepair {
    pub at: String,
    pub summary: String,
    pub old_path: String,
    pub new_path: String,
    pub offset: u64,
    pub repaired_hash: String,
}

/// Persisted routine record in `<dataDir>/cron/jobs.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutineJob {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub schedule: Schedule,
    pub prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub view: Option<RoutineView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skills: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub script: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub no_agent: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notifications: Option<RoutineNotifications>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state_max_entries: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub internal: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
    pub paused: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub system: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path_repairs: Option<Vec<RoutinePathRepair>>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default)]
pub struct RoutineJobDef {
    pub name: String,
    pub title: Option<String>,
    pub schedule: Option<Schedule>,
    pub prompt: String,
    pub message: Option<String>,
    pub view: Option<RoutineView>,
    pub context: Option<String>,
    pub skills: Option<Vec<String>>,
    pub script: Option<String>,
    pub no_agent: bool,
    pub notifications: Option<RoutineNotifications>,
    pub state_max_entries: Option<i64>,
    pub internal: bool,
    pub session_id: Option<String>,
    pub profile: Option<String>,
    pub paused: bool,
    pub system: bool,
    pub path_repairs: Option<Vec<RoutinePathRepair>>,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
}

/// Fields that can change on an existing routine. Double options distinguish an absent field
/// from explicitly clearing a nullable field.
#[derive(Debug, Clone, Default)]
pub struct RoutineJobPatch {
    pub title: Option<String>,
    pub prompt: Option<String>,
    pub message: Option<Option<String>>,
    pub view: Option<Option<RoutineView>>,
    pub session_id: Option<String>,
    pub profile: Option<Option<String>>,
    pub context: Option<Option<String>>,
    pub schedule: Option<Schedule>,
    pub skills: Option<Vec<String>>,
    pub script: Option<Option<String>>,
    pub no_agent: Option<bool>,
    pub paused: Option<bool>,
    pub notifications: Option<Option<RoutineNotifications>>,
    pub state_max_entries: Option<Option<i64>>,
}

pub fn view_format_from_code(code: &str) -> &'static str {
    if code.trim_start().starts_with("<svg") {
        "svg"
    } else {
        "html"
    }
}

impl RoutineJob {
    pub fn is_system(&self) -> bool {
        self.system == Some(true)
    }

    pub fn is_internal(&self) -> bool {
        self.internal == Some(true)
    }

    pub fn is_one_shot(&self) -> bool {
        matches!(self.schedule, Schedule::Once { .. })
    }

    pub fn next_run(
        &self,
        from: chrono::DateTime<chrono::Local>,
    ) -> Result<Option<chrono::DateTime<chrono::Local>>, super::RoutineError> {
        if self.paused {
            return Ok(None);
        }
        super::schedule::next_run_at(&self.schedule, from)
    }
}
