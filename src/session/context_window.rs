//! Context window resolution and the compaction threshold derived from it.
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::Value;

pub const DEFAULT_CONTEXT_WINDOW: u64 = 200_000;
const MAX_CONTEXT_TOKENS: u64 = 260_000;

/// Late requests grow only into this cap: every step pays for the whole context.
pub fn compaction_limit(window_size: u64) -> u64 {
    if window_size > MAX_CONTEXT_TOKENS {
        MAX_CONTEXT_TOKENS
    } else {
        (window_size as f64 * 0.8).floor() as u64
    }
}

/// Threshold with an explicit compaction ratio: the baseline limit when the ratio is absent.
pub fn compaction_limit_with(window_size: u64, threshold: Option<f64>) -> u64 {
    match threshold {
        Some(ratio) if ratio > 0.0 && ratio <= 1.0 => {
            ((window_size as f64 * ratio).floor() as u64).min(MAX_CONTEXT_TOKENS)
        }
        _ => compaction_limit(window_size),
    }
}

/// Accepts a positive number or numeric string; floors it and rejects non-positive values.
pub fn normalize_window(value: Option<&Value>) -> Option<u64> {
    let number = match value? {
        Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                return None;
            }
            trimmed.parse::<f64>().ok()?
        }
        Value::Number(number) => number.as_f64()?,
        _ => return None,
    };
    if !number.is_finite() {
        return None;
    }
    let floored = number.floor();
    if floored <= 0.0 {
        None
    } else {
        Some(floored as u64)
    }
}

pub fn healthy_window(value: Option<u64>) -> u64 {
    value
        .filter(|window| *window > 0)
        .unwrap_or(DEFAULT_CONTEXT_WINDOW)
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WindowOptions {
    pub model: Option<String>,
    pub context_window: Option<Value>,
    pub cwd: Option<PathBuf>,
}

impl WindowOptions {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn model(mut self, model: impl Into<String>) -> Self {
        self.model = Some(model.into());
        self
    }

    pub fn context_window(mut self, value: impl Into<Value>) -> Self {
        self.context_window = Some(value.into());
        self
    }

    pub fn cwd(mut self, cwd: impl Into<PathBuf>) -> Self {
        self.cwd = Some(cwd.into());
        self
    }
}

fn read_catalog_window(cwd: &Path, provider: Option<&str>) -> Option<u64> {
    let provider = provider?;
    let path = cwd.join("providers.json");
    let raw = fs::read_to_string(path).ok()?;
    let Ok(Value::Object(entries)) = serde_json::from_str::<Value>(&raw) else {
        return None;
    };
    for (key, value) in entries {
        if key.to_lowercase() != provider {
            continue;
        }
        let Value::Object(record) = value else {
            return None;
        };
        let window = match record.get("contextWindow") {
            Some(Value::Null) | None => record.get("context_window"),
            Some(value) => Some(value),
        };
        return normalize_window(window);
    }
    None
}

fn split_model_provider(model: &str) -> Option<String> {
    let trimmed = model.trim();
    let (head, tail) = trimmed.split_once('/')?;
    let head = head.trim();
    (!head.is_empty() && !tail.trim().is_empty()).then(|| head.to_owned())
}

pub fn resolve_context_window(opts: &WindowOptions) -> u64 {
    if let Some(window) = normalize_window(opts.context_window.as_ref()) {
        return window;
    }
    let prefix = split_model_provider(opts.model.as_deref().unwrap_or(""));
    let cwd = opts
        .cwd
        .clone()
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_default();
    if let Some(window) =
        read_catalog_window(&cwd, prefix.as_deref().map(str::to_lowercase).as_deref())
    {
        return window;
    }
    DEFAULT_CONTEXT_WINDOW
}
