//! Base tools: files, search and the system shell.
mod files;
mod fuzzy_edit;
mod paths;
mod search;
mod shell;
mod text;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use crate::agent::invalidate_frozen_system;
use crate::memory::{MemoryLimits, validate_memory_write};
use crate::skills::skill_write_target;
use crate::tools::registry::{Tool, ToolError};
use paths::{assert_within_roots, resolve_input, resolve_real};
use text::sha256_hex;

#[derive(Debug, Clone)]
pub struct BaseToolsConfig {
    pub workspace: PathBuf,
    pub readable_roots: Option<Vec<PathBuf>>,
    pub writable_roots: Option<Vec<PathBuf>>,
    /// Folders inside the writable ones that stay out of reach.
    pub protected_write_roots: Vec<PathBuf>,
    /// Folder of the notes that enter the instructions, and how long each may be.
    pub profile_dir: PathBuf,
    pub memory_limits: MemoryLimits,
    pub skills_dirs: Vec<PathBuf>,
    pub require_fresh_read_for_edit: bool,
    pub capabilities: Option<crate::llm::provider_main::ModelCapabilities>,
}

impl BaseToolsConfig {
    pub fn new(workspace: PathBuf) -> Self {
        BaseToolsConfig {
            profile_dir: workspace.clone(),
            workspace,
            readable_roots: None,
            writable_roots: None,
            protected_write_roots: Vec::new(),
            memory_limits: MemoryLimits::default(),
            skills_dirs: Vec::new(),
            require_fresh_read_for_edit: false,
            capabilities: None,
        }
    }

    pub fn with_capabilities(
        mut self,
        capabilities: crate::llm::provider_main::ModelCapabilities,
    ) -> Self {
        self.capabilities = Some(capabilities);
        self
    }
}

#[derive(Clone)]
pub(crate) struct Shared {
    pub(crate) config: Arc<BaseToolsConfig>,
    read_hashes: Arc<Mutex<HashMap<String, String>>>,
    file_lock: Arc<Mutex<()>>,
}

impl Shared {
    /// Written paths arrive resolved, so the folders they are compared with are resolved too.
    fn new(mut config: BaseToolsConfig) -> Self {
        let real = |path: &PathBuf| resolve_real(path).unwrap_or_else(|_| path.clone());
        config.profile_dir = real(&config.profile_dir);
        config.skills_dirs = config.skills_dirs.iter().map(real).collect();
        Shared {
            config: Arc::new(config),
            read_hashes: Arc::new(Mutex::new(HashMap::new())),
            file_lock: Arc::new(Mutex::new(())),
        }
    }

    fn file_key(path: &Path) -> String {
        let key = path.to_string_lossy().into_owned();
        if cfg!(windows) {
            key.to_lowercase()
        } else {
            key
        }
    }

    pub(crate) fn remember_read(&self, abs: &Path, hash: String) {
        let mut hashes = self
            .read_hashes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        hashes.insert(Self::file_key(abs), hash);
    }

    pub(crate) fn read_hash(&self, abs: &Path) -> Option<String> {
        let hashes = self
            .read_hashes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        hashes.get(&Self::file_key(abs)).cloned()
    }

    pub(crate) fn lock_file(&self) -> std::sync::MutexGuard<'_, ()> {
        self.file_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub(crate) fn resolve_readable(&self, input: &str) -> Result<PathBuf, ToolError> {
        let abs = resolve_input(&self.config.workspace, input);
        assert_within_roots(&abs, self.config.readable_roots.as_deref(), "readable")
            .map_err(ToolError::Failed)
    }

    pub(crate) fn capabilities(&self) -> Option<crate::llm::provider_main::ModelCapabilities> {
        crate::tools::current_run_scope()
            .and_then(|scope| scope.capabilities)
            .or_else(|| self.config.capabilities)
    }

    pub(crate) fn resolve_writable(&self, input: &str) -> Result<PathBuf, ToolError> {
        let abs = resolve_input(&self.config.workspace, input);
        let target = assert_within_roots(&abs, self.config.writable_roots.as_deref(), "writable")
            .map_err(ToolError::Failed)?;
        if self.config.protected_write_roots.iter().any(|root| {
            assert_within_roots(&abs, Some(std::slice::from_ref(root)), "protected").is_ok()
        }) {
            return Err(ToolError::Failed(
                "This skill is outside the reviewer's write scope.".to_owned(),
            ));
        }
        Ok(target)
    }

    /// Saves a file; notes and skills that enter the instructions keep their rules and refresh them.
    pub(crate) fn save(&self, abs: &Path, input: &str, content: &str) -> Result<(), ToolError> {
        let config = &self.config;
        validate_memory_write(
            abs,
            &config.profile_dir,
            content,
            Some(&config.memory_limits),
        )
        .map_err(|error| ToolError::Failed(error.to_string()))?;
        crate::atomic::write_atomic(abs, content)
            .map_err(|error| ToolError::Failed(format!("cannot write {input}: {error}")))?;
        if skill_write_target(abs, &config.skills_dirs).is_some() {
            invalidate_frozen_system(&config.workspace, None);
        }
        self.remember_read(abs, sha256_hex(content.as_bytes()));
        Ok(())
    }
}

pub fn base_tools(workspace: PathBuf) -> Vec<Arc<dyn Tool>> {
    base_tools_with(BaseToolsConfig::new(workspace))
}

pub fn base_tools_with(config: BaseToolsConfig) -> Vec<Arc<dyn Tool>> {
    let shared = Shared::new(config);
    vec![
        Arc::new(files::ReadTool {
            shared: shared.clone(),
        }),
        Arc::new(files::WriteTool {
            shared: shared.clone(),
        }),
        Arc::new(files::EditTool {
            shared: shared.clone(),
        }),
        Arc::new(search::SearchFilesTool {
            shared: shared.clone(),
        }),
        Arc::new(shell::BashTool { shared }),
    ]
}

pub(crate) fn string_field<'a>(
    args: &'a serde_json::Value,
    key: &str,
) -> Result<&'a str, ToolError> {
    args.get(key)
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| ToolError::Failed(format!("{key} must be a string")))
}

pub(crate) fn optional_positive_int(
    args: &serde_json::Value,
    key: &str,
) -> Result<Option<usize>, ToolError> {
    match args.get(key) {
        None | Some(serde_json::Value::Null) => Ok(None),
        Some(value) => match value.as_u64() {
            Some(number) if number >= 1 => Ok(Some(number as usize)),
            _ => Err(ToolError::Failed(format!(
                "{key} must be a positive integer"
            ))),
        },
    }
}

pub(crate) fn optional_bool(
    args: &serde_json::Value,
    key: &str,
    default: bool,
) -> Result<bool, ToolError> {
    match args.get(key) {
        None | Some(serde_json::Value::Null) => Ok(default),
        Some(serde_json::Value::Bool(value)) => Ok(*value),
        Some(_) => Err(ToolError::Failed(format!("{key} must be a boolean"))),
    }
}

pub(crate) fn ok_json(
    value: serde_json::Value,
) -> Result<crate::tools::registry::ToolOutput, ToolError> {
    serde_json::to_string(&value)
        .map(crate::tools::registry::ToolOutput::text)
        .map_err(|error| ToolError::Failed(error.to_string()))
}
