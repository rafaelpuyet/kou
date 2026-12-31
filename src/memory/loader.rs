use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use chrono::NaiveDate;
use regex::Regex;

use crate::atomic::write_atomic;

use super::path_util::{absolute, read_lossy, resolve_from};
use super::templates::{
    MEMORY_MAX_CHARS, MEMORY_TEMPLATE, MemoryLimits, SHIPPED_SOUL_SHA256, SOUL_MAX_CHARS,
    SOUL_TEMPLATE, USER_MAX_CHARS, USER_TEMPLATE,
};
use super::{MemoryError, sha256_hex};

const DEFAULT_MEMORY_DIR: &str = "memory";

#[derive(Debug, Clone, Default)]
pub struct MemoryOptions {
    pub memory_dir: Option<String>,
}

impl MemoryOptions {
    pub fn with_dir(memory_dir: impl Into<String>) -> Self {
        MemoryOptions {
            memory_dir: Some(memory_dir.into()),
        }
    }
}

/// Profile folder: SOUL.md, USER.md, MEMORY.md and the agenda.
pub fn profile_dir(data_dir: &Path) -> PathBuf {
    absolute(data_dir).join("profiles").join("default")
}

/// Knowledge notes at the root plus `journal/<profile>/` inside; profiles sharing it share notes.
pub fn memory_dir_for(data_dir: &Path, opts: &MemoryOptions) -> PathBuf {
    let configured = opts.memory_dir.as_deref().unwrap_or("").trim();
    let name = if configured.is_empty() {
        DEFAULT_MEMORY_DIR
    } else {
        configured
    };
    resolve_from(data_dir, Path::new(name))
}

pub fn journal_dir_for(data_dir: &Path, opts: &MemoryOptions) -> PathBuf {
    memory_dir_for(data_dir, opts)
        .join("journal")
        .join("default")
}

pub fn soul_path_for(data_dir: &Path) -> PathBuf {
    profile_dir(data_dir).join("SOUL.md")
}

pub fn user_path_for(data_dir: &Path) -> PathBuf {
    profile_dir(data_dir).join("USER.md")
}

pub fn memory_path_for(data_dir: &Path) -> PathBuf {
    profile_dir(data_dir).join("MEMORY.md")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoadResult {
    pub path: PathBuf,
    pub content: String,
    pub created: bool,
    pub chars: usize,
    pub max_chars: usize,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemorySnapshot {
    pub soul: LoadResult,
    pub user: LoadResult,
    pub memory: LoadResult,
}

static DATE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b(\d{2})-(\d{2})-(\d{4})\b").expect("date regex"));

fn validate_dates(content: &str) -> Vec<String> {
    let mut warnings = Vec::new();
    for capture in DATE_RE.captures_iter(content) {
        let day: u32 = capture[1].parse().unwrap_or(0);
        let month: u32 = capture[2].parse().unwrap_or(0);
        let year: i32 = capture[3].parse().unwrap_or(-1);
        let valid = year >= 0 && NaiveDate::from_ymd_opt(year, month, day).is_some();
        if !valid {
            warnings.push(format!("invalid date: {}", &capture[0]));
        }
    }
    warnings
}

fn truncate_content(text: &str, max: usize) -> String {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= max {
        return text.to_owned();
    }
    let head = (max as f64 * 0.4).floor() as usize;
    let tail = max.saturating_sub(head);
    let omitted = chars.len() - max;
    let mut out: String = chars[..head].iter().collect();
    out.push_str(&format!("\n…[truncated {omitted} chars]…\n"));
    out.extend(chars[chars.len() - tail..].iter());
    out
}

fn load_or_seed(abs: &Path, template: &str, max_chars: usize) -> Result<LoadResult, MemoryError> {
    match read_lossy(abs) {
        Ok(raw) => {
            let mut warnings = validate_dates(&raw);
            let char_count = raw.chars().count();
            let over_limit = char_count > max_chars;
            if over_limit {
                warnings.push(format!(
                    "exceeds character limit ({char_count}/{max_chars} chars)"
                ));
            }
            Ok(LoadResult {
                path: abs.to_path_buf(),
                content: if over_limit {
                    truncate_content(&raw, max_chars)
                } else {
                    raw
                },
                created: false,
                chars: char_count,
                max_chars,
                warnings,
            })
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            if let Some(parent) = abs.parent() {
                fs::create_dir_all(parent)?;
            }
            write_atomic(abs, template)?;
            Ok(LoadResult {
                path: abs.to_path_buf(),
                content: template.to_owned(),
                created: true,
                chars: template.chars().count(),
                max_chars,
                warnings: Vec::new(),
            })
        }
        Err(error) => Err(error.into()),
    }
}

fn load_soul(abs: &Path) -> Result<LoadResult, MemoryError> {
    let mut soul = load_or_seed(abs, SOUL_TEMPLATE, SOUL_MAX_CHARS)?;
    let normalized = soul.content.replace("\r\n", "\n");
    if sha256_hex(normalized.trim()) == SHIPPED_SOUL_SHA256 {
        write_atomic(abs, SOUL_TEMPLATE)?;
        soul.content = SOUL_TEMPLATE.to_owned();
        soul.chars = SOUL_TEMPLATE.chars().count();
    }
    Ok(soul)
}

pub fn load_memory_snapshot(
    data_dir: &Path,
    _opts: Option<&MemoryOptions>,
    limits: Option<&MemoryLimits>,
) -> Result<MemorySnapshot, MemoryError> {
    let soul = load_soul(&soul_path_for(data_dir))?;
    let user = load_or_seed(
        &user_path_for(data_dir),
        USER_TEMPLATE,
        limits
            .and_then(|value| value.user)
            .unwrap_or(USER_MAX_CHARS),
    )?;
    let memory = load_or_seed(
        &memory_path_for(data_dir),
        MEMORY_TEMPLATE,
        limits
            .and_then(|value| value.memory)
            .unwrap_or(MEMORY_MAX_CHARS),
    )?;
    Ok(MemorySnapshot { soul, user, memory })
}
