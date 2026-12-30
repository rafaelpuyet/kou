//! Centralized logger: levels, secret redaction and the rotating `<dataDir>/logs/agent.log`.
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

use chrono::{SecondsFormat, Utc};
use regex::Regex;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Level {
    Error,
    Warn,
    Info,
    Debug,
}

impl Level {
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "error" => Some(Self::Error),
            "warn" => Some(Self::Warn),
            "info" => Some(Self::Info),
            "debug" => Some(Self::Debug),
            _ => None,
        }
    }

    fn order(self) -> u8 {
        match self {
            Self::Error => 0,
            Self::Warn => 1,
            Self::Info => 2,
            Self::Debug => 3,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Error => "ERROR",
            Self::Warn => "WARN",
            Self::Info => "INFO",
            Self::Debug => "DEBUG",
        }
    }
}

struct State {
    level: Level,
    file: Option<PathBuf>,
}

fn resolve_level_from_env() -> Level {
    std::env::var("LOG_LEVEL")
        .ok()
        .and_then(|value| Level::parse(&value))
        .unwrap_or(Level::Info)
}

static STATE: LazyLock<Mutex<State>> = LazyLock::new(|| {
    Mutex::new(State {
        level: resolve_level_from_env(),
        file: None,
    })
});

const MAX_BYTES: u64 = 5 * 1024 * 1024;

fn secret_patterns() -> &'static [Regex] {
    static PATTERNS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
        [
            r"\b(?:sk|rk|pk)-[A-Za-z0-9_-]{16,}\b",
            r"\bgsk_[A-Za-z0-9]{20,}\b",
            r"\bsk-ant-[A-Za-z0-9_-]{20,}\b",
            r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b",
            r"\b\d{6,}:[A-Za-z0-9_-]{30,}\b",
            r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b",
            r"(?i)\bBearer\s+[A-Za-z0-9._-]{8,}",
            r"(?i)\bBasic\s+[A-Za-z0-9+/=]{8,}",
            r"\bghp_[A-Za-z0-9]{20,}\b",
            r"\bgithub_pat_[A-Za-z0-9_]{20,}\b",
            r"\bAKIA[0-9A-Z]{16}\b",
            r#"(?i)(["']?(?:api[_-]?key|token|secret|password|authorization)["']?\s*[:=]\s*)["']?[^\s"',;}]{8,}["']?"#,
        ]
        .into_iter()
        .map(|pattern| Regex::new(pattern).expect("redaction regex"))
        .collect()
    });
    &PATTERNS
}

/// Only for what the owner reads on screen to decide: addresses and URLs stay, other secrets do not.
pub fn redact_secrets(text: &str) -> String {
    let mut out = text.to_owned();
    for pattern in secret_patterns() {
        out = pattern.replace_all(&out, "[REDACTED]").into_owned();
    }
    out
}

pub fn redact(text: &str) -> String {
    static URL_CREDENTIALS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)(https?://)[^/\s:@]+:[^/\s@]+@").expect("url credentials regex")
    });
    static EMAIL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b").expect("email regex")
    });
    let without_credentials = URL_CREDENTIALS.replace_all(text, "[REDACTED]");
    let without_secrets = redact_secrets(&without_credentials);
    EMAIL
        .replace_all(&without_secrets, "[REDACTED]")
        .into_owned()
}

fn ensure_log_dir(file: &Path) {
    if let Some(parent) = file.parent() {
        let _ = fs::create_dir_all(parent);
    }
}

/// Wires the rotating file sink (`<dataDir>/logs/agent.log`) and/or overrides the level.
pub fn configure_logging(data_dir: Option<&Path>, file: Option<&Path>, level: Option<&str>) {
    let mut state = STATE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(level) = level.and_then(Level::parse) {
        state.level = level;
    }
    if let Some(file) = file {
        state.file = Some(file.to_path_buf());
    } else if let Some(data_dir) = data_dir {
        state.file = Some(data_dir.join("logs").join("agent.log"));
    }
    if let Some(path) = &state.file {
        ensure_log_dir(path);
    }
}

/// Initializes logging with `<dataDir>/logs/agent.log` and the `LOG_LEVEL` from the environment.
pub fn init(data_dir: &Path) {
    let level = resolve_level_from_env();
    let mut state = STATE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    state.level = level;
    state.file = Some(data_dir.join("logs").join("agent.log"));
    if let Some(path) = state.file.clone() {
        ensure_log_dir(&path);
        // The baseline logger opens its sink at boot, so an untouched installation still has
        // the log file ready for tools that read it.
        let _ = OpenOptions::new().create(true).append(true).open(&path);
    }
}

/// Points the rotating file sink at `<dataDir>/logs/agent.log`.
pub fn set_data_dir(data_dir: &Path) {
    configure_logging(Some(data_dir), None, None);
}

pub fn set_level(level: Level) {
    let mut state = STATE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    state.level = level;
}

pub fn level() -> Level {
    STATE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .level
}

/// A normal event for the redacted log and the console.
#[macro_export]
macro_rules! log_info {
    ($($arg:tt)*) => {
        $crate::util::logger::info(format!($($arg)*))
    };
}

/// A warning for the redacted log and the console.
#[macro_export]
macro_rules! log_warn {
    ($($arg:tt)*) => {
        $crate::util::logger::warn(format!($($arg)*))
    };
}

fn append_line(file: &Path, line: &str) {
    let mut backup = file.as_os_str().to_owned();
    backup.push(".1");
    let backup = PathBuf::from(backup);
    if let Ok(metadata) = fs::metadata(file)
        && metadata.len() > MAX_BYTES
    {
        let _ = fs::remove_file(&backup);
        if fs::rename(file, &backup).is_err() {
            return;
        }
    }
    let mut options = OpenOptions::new();
    options.create(true).append(true);
    if let Ok(mut handle) = options.open(file) {
        let _ = writeln!(handle, "{line}");
    }
}

pub fn log(level: Level, message: &str) {
    let state = STATE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if level.order() > state.level.order() {
        return;
    }
    let file = state.file.clone();
    drop(state);
    let line = format!(
        "{} {} {}",
        Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
        level.label(),
        redact(message)
    );
    if matches!(level, Level::Error | Level::Warn) {
        eprintln!("{line}");
    } else {
        println!("{line}");
    }
    if let Some(file) = file {
        append_line(&file, &line);
    }
}

pub fn error(message: impl AsRef<str>) {
    log(Level::Error, message.as_ref());
}

pub fn warn(message: impl AsRef<str>) {
    log(Level::Warn, message.as_ref());
}

pub fn info(message: impl AsRef<str>) {
    log(Level::Info, message.as_ref());
}

pub fn debug(message: impl AsRef<str>) {
    log(Level::Debug, message.as_ref());
}
