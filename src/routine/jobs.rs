//! Routine job definitions, skill resolution, session binding and effective profiles.
use std::path::{Path, PathBuf};

use super::RoutineError;
use super::jobs_types::{
    ResolvedRoutineSkill, RoutineJobDefinition, RoutineSkillConfigReader, RoutineSkillDeps,
    RoutineSkillResolver,
};
use super::model::RoutineJob;
use super::schedule::Schedule;
use crate::session::{LEGACY_SESSION_ID, SessionStore};

pub use super::jobs_prompts::{DREAMING_RESULT, MANUAL_RESULT, ROUTINE_WORK};
pub use super::jobs_types::{
    RoutineNotificationConfig as RoutineNotifications, RoutineViewDef as RoutineView,
};
pub use super::title::{routine_title, routine_title_code};
pub use super::validate::define_routine_job;

pub fn routine_empty_output_reason(output: &str) -> Option<&'static str> {
    output
        .trim()
        .is_empty()
        .then_some("The routine returned no final response.")
}

fn skills_dirs(deps: &RoutineSkillDeps) -> Vec<PathBuf> {
    if let Some(dirs) = &deps.skills_dir {
        return dirs.clone();
    }
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let bundled = crate::skills::default_product_skills_dir(&cwd);
    crate::skills::skills_dirs_for(&deps.data_dir, &bundled)
}

pub fn routine_skill_resolver(deps: &RoutineSkillDeps) -> RoutineSkillResolver {
    if let Some(resolver) = &deps.read_skill {
        return resolver.clone();
    }
    let dirs = skills_dirs(deps);
    std::sync::Arc::new(move |name: &str| {
        let skill = crate::skills::read_skill(&dirs, name).map_err(|error| error.to_string())?;
        Ok(ResolvedRoutineSkill {
            name: skill.name,
            content: skill.content,
            config: None,
        })
    })
}

pub fn routine_skill_config_reader(deps: &RoutineSkillDeps) -> RoutineSkillConfigReader {
    if let Some(reader) = &deps.read_config {
        return reader.clone();
    }
    let dir = crate::skills::primary_skill_dir(&skills_dirs(deps));
    std::sync::Arc::new(move |name: &str| {
        let raw = match std::fs::read_to_string(dir.join(name).join("config.json")) {
            Ok(raw) => raw,
            Err(_) => return Ok(None),
        };
        let trimmed = raw.trim();
        Ok((!trimmed.is_empty()).then(|| trimmed.to_owned()))
    })
}

fn open_store(data_dir: &Path) -> Result<SessionStore, RoutineError> {
    let db = crate::storage::open_db(data_dir)?;
    Ok(SessionStore::open(db))
}

/// Destination chat session: the bound session while it exists, otherwise the default chat.
pub fn routine_session_destination(data_dir: &Path, session_id: Option<&str>) -> String {
    let wanted = session_id.unwrap_or("").trim();
    if !wanted.is_empty()
        && let Ok(store) = open_store(data_dir)
        && let Ok(Some(_)) = store.session(wanted)
    {
        return wanted.to_owned();
    }
    open_store(data_dir)
        .and_then(|store| store.default_session_id().map_err(RoutineError::from))
        .unwrap_or_else(|_| LEGACY_SESSION_ID.to_owned())
}

/// The routine's own profile, or the active profile in its destination session.
pub fn effective_routine_profile(data_dir: &Path, job: &RoutineJob) -> Option<String> {
    if job.is_system() {
        return None;
    }
    let own = job.profile.as_deref().unwrap_or("").trim();
    if !own.is_empty() {
        return Some(own.to_owned());
    }
    let destination = routine_session_destination(data_dir, job.session_id.as_deref());
    let store = open_store(data_dir).ok()?;
    let profile = store
        .session(&destination)
        .ok()
        .flatten()
        .and_then(|session| session.model_profile)
        .unwrap_or_default();
    let trimmed = profile.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

pub fn can_choose_routine_profile(job: &RoutineJob) -> bool {
    !job.is_system()
        && job.message.is_none()
        && job.view.is_none()
        && job.no_agent != Some(true)
        && job
            .notifications
            .as_ref()
            .and_then(|value| value.target.as_deref())
            != Some("session")
}

pub fn resolve_routine_skills(
    skills: Option<&[String]>,
    resolver: &RoutineSkillResolver,
    config_reader: Option<&RoutineSkillConfigReader>,
) -> Result<Vec<ResolvedRoutineSkill>, String> {
    let Some(skills) = skills.filter(|skills| !skills.is_empty()) else {
        return Ok(Vec::new());
    };
    let mut out = Vec::with_capacity(skills.len());
    for name in skills {
        let resolved = resolver(name)?;
        let config = match config_reader {
            Some(reader) => reader(name)?,
            None => None,
        };
        let config = config.filter(|value| !value.is_empty());
        out.push(ResolvedRoutineSkill {
            name: resolved.name,
            content: resolved.content,
            config,
        });
    }
    Ok(out)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkillPreflight {
    pub ok: bool,
    pub warning: Option<String>,
}

pub fn preflight_routine_skills(
    skills: Option<&[String]>,
    resolver: &RoutineSkillResolver,
) -> SkillPreflight {
    let Some(skills) = skills.filter(|skills| !skills.is_empty()) else {
        return SkillPreflight {
            ok: true,
            warning: None,
        };
    };
    for name in skills {
        if let Err(error) = resolver(name) {
            return SkillPreflight {
                ok: false,
                warning: Some(format!("blocked: {error}")),
            };
        }
    }
    SkillPreflight {
        ok: true,
        warning: None,
    }
}

pub fn is_simple_schedule(schedule: &Schedule) -> bool {
    !matches!(schedule, Schedule::Events)
}

pub fn validate_definition_shape(def: RoutineJobDefinition) -> Result<RoutineJob, RoutineError> {
    define_routine_job(def)
}

pub use super::jobs_message::{
    ConversationEntry, ROUTINE_CHAT_LIMIT, ROUTINE_LATE_HINT_MS, RoutineMessageOptions,
    build_routine_user_message, format_chat_snapshot, format_routine_timing,
};
pub use super::validate::validate_notifications;
pub use super::validate::{
    is_valid_routine_name, is_valid_skill_name, is_valid_view, job_def_from_job,
};
