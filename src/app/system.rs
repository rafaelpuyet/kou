//! System prompt assembly for the full runtime, composed from the agent layer.
use std::path::{Path, PathBuf};

use crate::agent::system::{SystemOptions, get_frozen_system};
use crate::config::Config;
use crate::memory::MemoryLimits;
use crate::session::LEGACY_SESSION_ID;
use crate::skills::{default_product_skills_dir, skills_dirs_for, sync_product_skills};

use super::RuntimeError;

#[derive(Debug, Clone)]
pub struct PromptOptions {
    pub channel: String,
    pub session: String,
    pub model: Option<String>,
    pub skip_project: bool,
    pub skip_memory: bool,
    pub fresh: bool,
    pub no_cache: bool,
}

impl Default for PromptOptions {
    fn default() -> Self {
        PromptOptions {
            channel: "push".to_owned(),
            session: LEGACY_SESSION_ID.to_owned(),
            model: None,
            skip_project: false,
            skip_memory: false,
            fresh: false,
            no_cache: false,
        }
    }
}

pub(crate) fn memory_dir(config: &Config, data_dir: &Path) -> PathBuf {
    let dir = Path::new(&config.memory_dir);
    if dir.is_absolute() {
        crate::memory::path_util::normalize(dir)
    } else {
        crate::memory::path_util::resolve_from(data_dir, dir)
    }
}

pub(crate) fn skills_dirs(cwd: &Path, data_dir: &Path) -> Vec<PathBuf> {
    skills_dirs_for(data_dir, &default_product_skills_dir(cwd))
}

pub(crate) fn sync_skills(cwd: &Path, data_dir: &Path) {
    let dirs = skills_dirs(cwd, data_dir);
    let _ = sync_product_skills(&dirs);
}

fn apply_runtime_details(prompt: String, config: &Config) -> String {
    let timezone = crate::config::resolve_timezone(&config.timezone);
    let timezone = if timezone.is_empty() {
        "UTC".to_owned()
    } else {
        timezone
    };
    prompt
        .lines()
        .map(|line| {
            if line.starts_with("Timezone: ") {
                format!("Timezone: {timezone} (routine schedules and `date` use it)")
            } else {
                line.to_owned()
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Builds the complete system prompt with profile notes, memory, skills, tool guidance,
/// configured timezone and current date. The channel selects which run guidance is included.
pub fn runtime_system_prompt(
    config: &Config,
    cwd: &Path,
    data_dir: &Path,
    tools: &[String],
    options: &PromptOptions,
) -> Result<String, RuntimeError> {
    let skills_dirs = skills_dirs(cwd, data_dir);
    let memory_dir = memory_dir(config, data_dir);
    let limits = memory_limits(config);
    let opts = SystemOptions {
        data_dir: data_dir.to_path_buf(),
        agent_id: options.session.clone(),
        skills_dirs,
        cwd: Some(cwd.to_path_buf()),
        session: Some(options.session.clone()),
        session_name: None,
        model: options.model.clone(),
        channel: Some(options.channel.clone()),
        context_window: config.context_window,
        memory_dir: Some(memory_dir.to_string_lossy().into_owned()),
        tools: Some(tools.to_vec()),
        memory_limits: Some(limits),
        fresh: options.fresh,
        skip_project: options.skip_project,
        skip_memory: options.skip_memory,
        scratch_dir: None,
        no_cache: options.no_cache,
    };
    let frozen =
        get_frozen_system(&opts).map_err(|error| RuntimeError::System(error.to_string()))?;
    Ok(apply_runtime_details(frozen.system, config))
}

pub(crate) fn memory_limits(config: &Config) -> MemoryLimits {
    MemoryLimits {
        user: Some(config.memory.user_char_limit as usize),
        memory: Some(config.memory.memory_char_limit as usize),
    }
}
