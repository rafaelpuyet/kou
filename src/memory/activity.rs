// Activity reports stay outside the journal until the nightly close assembles them.
use std::fs;
use std::path::Path;
use std::sync::LazyLock;

use chrono::{DateTime, Local};
use regex::Regex;

use crate::atomic::write_atomic;

use super::journal::{activity_path_for, inert_body, local_time};
use super::loader::MemoryOptions;
use super::path_util::read_optional_lossy;
use super::{MemoryError, lock_fs};

static SECRET_PATTERNS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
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
    .iter()
    .map(|pattern| Regex::new(pattern).expect("redaction regex"))
    .collect()
});

static URL_CREDENTIALS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(https?://)[^/\s:@]+:[^/\s@]+@").expect("url regex"));
static EMAIL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b").expect("email regex")
});

fn redact(text: &str) -> String {
    let without_urls = URL_CREDENTIALS.replace_all(text, "[REDACTED]");
    let mut out = without_urls.into_owned();
    for pattern in SECRET_PATTERNS.iter() {
        out = pattern.replace_all(&out, "[REDACTED]").into_owned();
    }
    EMAIL.replace_all(&out, "[REDACTED]").into_owned()
}

#[derive(Debug, Clone, Default)]
pub struct ActivityReportOptions {
    pub at: Option<DateTime<Local>>,
    pub session_id: Option<String>,
    pub routine: Option<String>,
    pub source: Option<String>,
}

pub fn append_activity_report(
    data_dir: &Path,
    date: &str,
    body: &str,
    opts: Option<&MemoryOptions>,
    entry_key: Option<&str>,
    when: Option<ActivityReportOptions>,
) -> Result<String, MemoryError> {
    let trimmed = redact(body).trim().to_owned();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    let path = activity_path_for(data_dir, date, opts);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let options = when.unwrap_or_default();
    let at = options.at.unwrap_or_else(Local::now);
    let session_id = options.session_id.unwrap_or_default().trim().to_owned();
    let routine = options.routine.unwrap_or_default().trim().to_owned();
    let source = options.source.unwrap_or_default().trim().to_owned();
    let marker = entry_key
        .map(|key| format!("<!-- {key} -->"))
        .unwrap_or_default();
    let mut markers = Vec::new();
    if !marker.is_empty() {
        markers.push(marker.clone());
    }
    if !session_id.is_empty() {
        markers.push(format!("<!-- session:{session_id} -->"));
    }
    if !routine.is_empty() {
        markers.push(format!("<!-- routine:{routine} -->"));
    }
    if !source.is_empty() {
        markers.push(format!("<!-- source:{source} -->"));
    }
    let markers = markers.join("\n");
    let block = format!(
        "\n## {}\n\n{}{}\n",
        local_time(at),
        if markers.is_empty() {
            String::new()
        } else {
            format!("{markers}\n\n")
        },
        inert_body(&trimmed)
    );
    let _guard = lock_fs();
    let existing = read_optional_lossy(&path)?.unwrap_or_default();
    if !marker.is_empty() && existing.contains(&marker) {
        return Ok(trimmed);
    }
    write_atomic(&path, &(existing + &block))?;
    Ok(trimmed)
}
