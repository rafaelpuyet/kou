//! Shared job-definition types for routine skills and validation.
use std::sync::Arc;

use super::model::{RoutineJobDef, RoutineNotifications, RoutineView};

pub use super::jobs_prompts::{DREAMING_RESULT, MANUAL_RESULT, ROUTINE_WORK};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedRoutineSkill {
    pub name: String,
    pub content: String,
    pub config: Option<String>,
}

pub type RoutineSkillResolver =
    Arc<dyn Fn(&str) -> Result<ResolvedRoutineSkill, String> + Send + Sync>;
pub type RoutineSkillConfigReader =
    Arc<dyn Fn(&str) -> Result<Option<String>, String> + Send + Sync>;

#[derive(Clone, Default)]
pub struct RoutineSkillDeps {
    pub data_dir: std::path::PathBuf,
    pub skills_dir: Option<Vec<std::path::PathBuf>>,
    pub read_skill: Option<RoutineSkillResolver>,
    pub read_config: Option<RoutineSkillConfigReader>,
}

pub type RoutineJobDefinition = RoutineJobDef;
pub type RoutineViewDef = RoutineView;
pub type RoutineNotificationConfig = RoutineNotifications;
