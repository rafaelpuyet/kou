// Assembles the system prompt from the profile notes, guidance, skills and project context.
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

use crate::memory::loader::{MemoryOptions, load_memory_snapshot, memory_dir_for, profile_dir};
use crate::memory::templates::{MEMORY_MAX_CHARS, USER_MAX_CHARS};
use crate::memory::{MemoryError, MemoryLimits};
use crate::skills::load_skills_index;

use super::guidance::{
    MEMORY_BLOCK_TITLE, RUNTIME_ENVIRONMENT_END, RUNTIME_ENVIRONMENT_HEADING, USER_BLOCK_TITLE,
    build_runtime_environment, render_memory_block,
};
use super::prompt::judgment::CLOSING_STANCE;
use super::prompt::sections::{GuidanceOptions, build_guidance_blocks};

#[derive(Debug, Clone, Default)]
pub struct SystemParts {
    pub soul: String,
    pub user: String,
    pub memory: String,
    pub skills_index: String,
    pub project: String,
    pub session: Option<String>,
    pub session_name: Option<String>,
    pub model: Option<String>,
    pub channel: Option<String>,
    pub context_window: Option<u64>,
    pub profile_dir: Option<String>,
    pub memory_dir: Option<String>,
    pub skills_dir: Option<String>,
    pub skills_dirs: Vec<String>,
    pub data_dir: Option<String>,
    pub scratch_dir: Option<String>,
    /// Registered tool names: the execution guidance is filtered to them.
    pub tools: Option<Vec<String>>,
    /// Omit the MEMORY and USER PROFILE blocks (subagent: same prompt, no memory).
    pub skip_memory: bool,
    pub memory_chars: Option<usize>,
    pub memory_max: Option<usize>,
    pub user_chars: Option<usize>,
    pub user_max: Option<usize>,
}

fn session_line(name: &str, id: Option<&str>) -> String {
    let label = match id.filter(|id| !id.is_empty()) {
        None => format!("\"{name}\""),
        Some(id) => format!("\"{name}\" (id `{id}`)"),
    };
    format!("## Chat session\n\nYou are in the chat session {label}.")
}

/// Pure prompt assembly: section order is stable guidance first, volatile memory and environment last.
pub fn build_system_prompt(parts: &SystemParts) -> String {
    let mut sections: Vec<String> = Vec::new();
    let soul = parts.soul.trim();
    if !soul.is_empty() {
        sections.push(soul.to_owned());
    }
    let guidance = build_guidance_blocks(&GuidanceOptions {
        profile_dir: parts.profile_dir.as_deref(),
        memory_dir: parts.memory_dir.as_deref(),
        channel: parts.channel.as_deref(),
        tools: parts.tools.as_deref(),
    });
    sections.extend(guidance);
    let project = parts.project.trim();
    if !project.is_empty() {
        sections.push(format!(
            "# Project Context\n\nThe following project context files have been loaded and should be followed:\n\n{project}"
        ));
    }
    let skills = parts.skills_index.trim();
    let has_skill_tool = parts
        .tools
        .as_ref()
        .is_none_or(|tools| tools.iter().any(|tool| tool == "skill"));
    if !skills.is_empty() && has_skill_tool {
        sections.push(skills.to_owned());
    }
    if !parts.skip_memory {
        let mem_block = render_memory_block(
            MEMORY_BLOCK_TITLE,
            &parts.memory,
            parts
                .memory_chars
                .unwrap_or_else(|| parts.memory.chars().count()),
            parts.memory_max.unwrap_or(MEMORY_MAX_CHARS),
        );
        if !mem_block.is_empty() {
            sections.push(mem_block);
        }
        let user_block = render_memory_block(
            USER_BLOCK_TITLE,
            &parts.user,
            parts
                .user_chars
                .unwrap_or_else(|| parts.user.chars().count()),
            parts.user_max.unwrap_or(USER_MAX_CHARS),
        );
        if !user_block.is_empty() {
            sections.push(user_block);
        }
    }
    if let Some(name) = parts
        .session_name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
    {
        sections.push(session_line(name, parts.session.as_deref()));
    }
    let mut meta: Vec<String> = Vec::new();
    if let Some(session) = parts.session.as_deref().filter(|value| !value.is_empty()) {
        meta.push(format!("Session ID: {session}"));
    }
    if let Some(model) = parts.model.as_deref().filter(|value| !value.is_empty()) {
        meta.push(format!("Model: {model}"));
    }
    if let Some(channel) = parts.channel.as_deref().filter(|value| !value.is_empty()) {
        meta.push(format!("Platform: {channel}"));
    }
    if !meta.is_empty() {
        sections.push(meta.join("\n"));
    }
    let environment = build_runtime_environment(
        parts.scratch_dir.as_deref().map(Path::new),
        parts
            .data_dir
            .as_deref()
            .filter(|value| !value.is_empty())
            .map(Path::new),
        &parts.skills_dirs,
    );
    sections.push(format!(
        "{RUNTIME_ENVIRONMENT_HEADING}\n\n{environment}\n\n{RUNTIME_ENVIRONMENT_END}"
    ));
    sections.push(CLOSING_STANCE.to_owned());
    sections.join("\n\n")
}

#[derive(Debug, Clone, Default)]
pub struct SystemOptions {
    pub data_dir: PathBuf,
    pub agent_id: String,
    pub skills_dirs: Vec<PathBuf>,
    pub cwd: Option<PathBuf>,
    pub session: Option<String>,
    /// Chat session name; resolved from the registry by agent id when omitted.
    pub session_name: Option<String>,
    pub model: Option<String>,
    pub channel: Option<String>,
    pub context_window: Option<u64>,
    pub memory_dir: Option<String>,
    /// Registered tool names: the execution guidance only names tools that exist.
    pub tools: Option<Vec<String>>,
    pub memory_limits: Option<MemoryLimits>,
    /// Rebuild even if a cached one exists; never replaces the cached copy.
    pub fresh: bool,
    /// Skip project context (AGENTS.md). Scheduled runs have no project context.
    pub skip_project: bool,
    /// Skip the MEMORY and USER PROFILE blocks: a subagent gets no user memory.
    pub skip_memory: bool,
    pub scratch_dir: Option<PathBuf>,
    /// Bypass the frozen-prompt cache: always rebuild, never store. For scheduled runs.
    pub no_cache: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrozenSystem {
    pub system: String,
    pub from_cache: bool,
}

struct SystemEntry {
    inputs: String,
    system: String,
    session: String,
    session_name: String,
}

static FROZEN_SYSTEMS: LazyLock<Mutex<HashMap<String, SystemEntry>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn lock_cache() -> std::sync::MutexGuard<'static, HashMap<String, SystemEntry>> {
    FROZEN_SYSTEMS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn system_key(data_dir: &Path, agent_id: &str) -> String {
    format!(
        "{}\0{agent_id}",
        crate::memory::path_util::absolute(data_dir).display()
    )
}

fn entry_key(
    data_dir: &Path,
    agent_id: &str,
    model: &str,
    channel: &str,
    context_window: u64,
) -> String {
    format!(
        "{}\0{model}\0{channel}\0{context_window}",
        system_key(data_dir, agent_id)
    )
}

pub fn invalidate_frozen_system(data_dir: &Path, agent_id: Option<&str>) {
    let key = system_key(data_dir, "");
    let prefix = match agent_id {
        None => key,
        Some(agent_id) => format!("{}\0", system_key(data_dir, agent_id)),
    };
    lock_cache().retain(|entry, _| !entry.starts_with(&prefix));
}

/// Loads AGENTS.md as project context. Never fails.
fn load_project_context(cwd: &Path) -> String {
    let path = crate::memory::path_util::absolute(cwd).join("AGENTS.md");
    match fs::read_to_string(path) {
        Ok(content) if !content.trim().is_empty() => content,
        _ => String::new(),
    }
}

fn lookup_session_name(data_dir: &Path, agent_id: &str) -> String {
    let Ok(db) = crate::storage::open_db(data_dir) else {
        return String::new();
    };
    let store = crate::session::SessionStore::open(db);
    store
        .session(agent_id)
        .ok()
        .flatten()
        .map(|info| info.name)
        .unwrap_or_default()
}

fn inputs_of(opts: &SystemOptions, session_name: &str, scratch_dir: &Path) -> String {
    let skills_dirs: Vec<String> = opts
        .skills_dirs
        .iter()
        .map(|path| path.to_string_lossy().into_owned())
        .collect();
    let limits = opts
        .memory_limits
        .map(|limits| [limits.user, limits.memory]);
    serde_json::json!([
        &opts.memory_dir,
        skills_dirs,
        &opts.tools,
        limits,
        opts.cwd
            .as_ref()
            .map(|path| path.to_string_lossy().into_owned()),
        scratch_dir.to_string_lossy(),
        session_name,
    ])
    .to_string()
}

/// Loads the profile, skills and project context and serves a prompt frozen per session variant.
pub fn get_frozen_system(opts: &SystemOptions) -> Result<FrozenSystem, MemoryError> {
    let data_dir = opts.data_dir.as_path();
    let session = opts
        .session
        .clone()
        .unwrap_or_else(|| opts.agent_id.clone());
    let model = opts.model.clone().unwrap_or_default();
    let channel = opts
        .channel
        .clone()
        .unwrap_or_else(|| "internal".to_owned());
    let context_window = opts.context_window.unwrap_or(0);
    let key = entry_key(data_dir, &opts.agent_id, &model, &channel, context_window);
    let bypass_cache = opts.no_cache || opts.skip_project || opts.skip_memory;
    let session_name = opts
        .session_name
        .clone()
        .unwrap_or_else(|| lookup_session_name(data_dir, &opts.agent_id));
    let scratch_dir = opts
        .scratch_dir
        .clone()
        .unwrap_or_else(|| data_dir.join("scratch"));
    let inputs = inputs_of(opts, &session_name, &scratch_dir);
    if !bypass_cache && !opts.fresh {
        let cache = lock_cache();
        if let Some(prev) = cache.get(&key)
            && prev.inputs == inputs
            && prev.session == session
            && prev.session_name == session_name
        {
            return Ok(FrozenSystem {
                system: prev.system.clone(),
                from_cache: true,
            });
        }
    }
    let mem_opts = MemoryOptions {
        memory_dir: opts.memory_dir.clone(),
    };
    let memory = load_memory_snapshot(data_dir, Some(&mem_opts), opts.memory_limits.as_ref())?;
    let skills_index = if opts.skills_dirs.is_empty() {
        String::new()
    } else {
        load_skills_index(&opts.skills_dirs)
    };
    let project = if opts.skip_project {
        String::new()
    } else {
        let cwd = opts
            .cwd
            .clone()
            .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
        load_project_context(&cwd)
    };
    let _ = fs::create_dir_all(&scratch_dir);
    let skills_dirs: Vec<String> = opts
        .skills_dirs
        .iter()
        .map(|path| path.to_string_lossy().into_owned())
        .collect();
    let parts = SystemParts {
        soul: memory.soul.content,
        user: memory.user.content,
        memory: memory.memory.content,
        memory_chars: Some(memory.memory.chars),
        memory_max: Some(memory.memory.max_chars),
        user_chars: Some(memory.user.chars),
        user_max: Some(memory.user.max_chars),
        skills_index,
        project,
        session: Some(session.clone()),
        session_name: (!session_name.trim().is_empty()).then(|| session_name.clone()),
        model: (!model.is_empty()).then_some(model.clone()),
        channel: Some(channel.clone()),
        context_window: Some(context_window),
        memory_dir: Some(
            memory_dir_for(data_dir, &mem_opts)
                .to_string_lossy()
                .into_owned(),
        ),
        profile_dir: Some(profile_dir(data_dir).to_string_lossy().into_owned()),
        skills_dir: opts
            .skills_dirs
            .first()
            .map(|path| path.to_string_lossy().into_owned()),
        skills_dirs,
        data_dir: Some(data_dir.to_string_lossy().into_owned()),
        scratch_dir: Some(scratch_dir.to_string_lossy().into_owned()),
        tools: opts.tools.clone(),
        skip_memory: opts.skip_memory,
    };
    let system = build_system_prompt(&parts);
    if !bypass_cache && !opts.fresh {
        lock_cache().insert(
            key,
            SystemEntry {
                inputs,
                system: system.clone(),
                session,
                session_name,
            },
        );
    }
    Ok(FrozenSystem {
        system,
        from_cache: false,
    })
}
