// Dreaming's night record: one dated folder at the root of the data dir, a durable log inside,
// and an index that says what each night left without opening every folder.
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use chrono::{DateTime, Datelike, Local, NaiveDate, TimeZone, Timelike};
use regex::Regex;

use crate::atomic::write_atomic;

use super::MemoryError;
use super::loader::MemoryOptions;
use super::path_util::{absolute, comparable, read_optional_lossy, resolve_real};

pub const DREAMING_KEEP_DAYS: i64 = 7;
pub const DREAMING_INDEX_MAX_LINES: usize = 500;
const DAY_MS: i64 = 86_400_000;
const INDEX_HEADER: &str = "# Dreaming index\n";

static LEGACY_FOLDER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(\d{4})-(\d{2})-(\d{2})$").expect("legacy folder regex"));
static CURRENT_FOLDER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(\d{2})-(\d{2})-(\d{4})$").expect("current folder regex"));
static INDEX_DATE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\d{2}-\d{2}-\d{4}$").expect("index date regex"));
static INDEX_HOUR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\d{2}:\d{2}$").expect("index hour regex"));
static CLOSED_TAIL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?s)\n## (?:closed|unfinished) [^\n]+\s*$").expect("closed tail regex")
});
static OPEN_TAIL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^# [^\n]+ — started|\n## restarted) \d\d:\d\d\s*$").expect("open tail regex")
});

/// Outside the memory folder on purpose: memory is what the person told us and what we keep
/// about them; this is the night analyst's work product.
pub fn dreaming_root_for(data_dir: &Path, _opts: Option<&MemoryOptions>) -> PathBuf {
    absolute(data_dir).join("dreaming")
}

pub fn verified_dreaming_root(
    data_dir: &Path,
    opts: Option<&MemoryOptions>,
) -> Result<PathBuf, MemoryError> {
    let expected = resolve_real(&absolute(data_dir))?.join("dreaming");
    let actual = resolve_real(&dreaming_root_for(data_dir, opts))?;
    if comparable(&expected) != comparable(&actual) {
        return Err(MemoryError::invalid(
            "Dreaming's root folder was redirected.",
        ));
    }
    Ok(expected)
}

pub fn dreaming_index_path(
    data_dir: &Path,
    opts: Option<&MemoryOptions>,
) -> Result<PathBuf, MemoryError> {
    Ok(verified_dreaming_root(data_dir, opts)?.join("index.md"))
}

/// dd-mm-yyyy, the same shape the journal uses.
pub fn dreaming_date(now: DateTime<Local>) -> String {
    format!("{:02}-{:02}-{:04}", now.day(), now.month(), now.year())
}

fn date_of_folder(name: &str) -> Option<i64> {
    let (year, month, day) = if let Some(capture) = LEGACY_FOLDER_RE.captures(name) {
        (
            capture[1].parse::<i32>().ok()?,
            capture[2].parse::<u32>().ok()?,
            capture[3].parse::<u32>().ok()?,
        )
    } else if let Some(capture) = CURRENT_FOLDER_RE.captures(name) {
        (
            capture[3].parse::<i32>().ok()?,
            capture[2].parse::<u32>().ok()?,
            capture[1].parse::<u32>().ok()?,
        )
    } else {
        return None;
    };
    let date = NaiveDate::from_ymd_opt(year, month, day)?;
    let naive = date.and_hms_opt(0, 0, 0)?;
    Local
        .from_local_datetime(&naive)
        .earliest()
        .map(|value| value.timestamp_millis())
}

pub fn is_dated_dreaming_folder(name: &str) -> bool {
    date_of_folder(name).is_some()
}

fn remove_any(path: &Path) -> std::io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() && !meta.file_type().is_symlink() => fs::remove_dir_all(path),
        Ok(meta) if meta.is_dir() => fs::remove_dir(path),
        Ok(_) => fs::remove_file(path),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

/// Removes everything in the folders past the window except the log; without a log the folder
/// goes whole. The index lives at the root and is never touched.
pub fn prune_dreaming_drafts(
    data_dir: &Path,
    opts: Option<&MemoryOptions>,
    keep_days: i64,
    now: DateTime<Local>,
) -> Result<Vec<String>, MemoryError> {
    let root = verified_dreaming_root(data_dir, opts)?;
    let Ok(entries) = fs::read_dir(&root) else {
        return Ok(Vec::new());
    };
    let cutoff = now.timestamp_millis() - keep_days.max(1) * DAY_MS;
    let mut removed = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !CURRENT_FOLDER_RE.is_match(&name) {
            continue;
        }
        let Some(at) = date_of_folder(&name) else {
            continue;
        };
        if !entry.file_type().is_ok_and(|kind| kind.is_dir()) || at > cutoff {
            continue;
        }
        let target = root.join(&name);
        let failed = (|| -> std::io::Result<()> {
            if comparable(&target) != comparable(&resolve_real(&target)?) {
                return Ok(());
            }
            let mut kept_log = false;
            let mut removed_any = false;
            for child in fs::read_dir(&target)? {
                let child = child?;
                if child.file_type()?.is_file() && child.file_name() == "log.md" {
                    kept_log = true;
                    continue;
                }
                remove_any(&child.path())?;
                removed_any = true;
            }
            if !kept_log {
                fs::remove_dir_all(&target)?;
                removed_any = true;
            }
            if removed_any {
                removed.push(name.clone());
            }
            Ok(())
        })();
        if failed.is_err() {
            // A folder that cannot go is retried next night.
        }
    }
    Ok(removed)
}

fn clock(now: DateTime<Local>) -> String {
    format!("{:02}:{:02}", now.hour(), now.minute())
}

fn ensure_dreaming_run_inner(
    data_dir: &Path,
    date: &str,
    now: DateTime<Local>,
    opts: Option<&MemoryOptions>,
) -> Result<(), MemoryError> {
    let root = verified_dreaming_root(data_dir, opts)?;
    fs::create_dir_all(&root)?;
    compact_dreaming_index(data_dir, opts, now);
    let index = root.join("index.md");
    if read_optional_lossy(&index)?.is_none() {
        write_atomic(&index, INDEX_HEADER)?;
    }
    let folder = root.join(date);
    fs::create_dir_all(&folder)?;
    let log = folder.join("log.md");
    match read_optional_lossy(&log)? {
        None => write_atomic(&log, &format!("# {date} — started {}\n", clock(now)))?,
        Some(body) => {
            if CLOSED_TAIL_RE.is_match(&body) {
                write_atomic(&log, &format!("{body}\n## restarted {}\n", clock(now)))?;
            }
        }
    }
    Ok(())
}

/// The runtime opens the night: index scaffold, dated folder and a log with its start time.
/// Best-effort on purpose: a record that fails must not take the run down with it.
pub fn ensure_dreaming_run(
    data_dir: &Path,
    date: &str,
    now: DateTime<Local>,
    opts: Option<&MemoryOptions>,
) {
    let _ = ensure_dreaming_run_inner(data_dir, date, now, opts);
}

fn close_dreaming_run_inner(
    data_dir: &Path,
    date: &str,
    outcome: &str,
    now: DateTime<Local>,
    opts: Option<&MemoryOptions>,
) -> Result<(), MemoryError> {
    let root = verified_dreaming_root(data_dir, opts)?;
    let log = root.join(date).join("log.md");
    let Some(body) = read_optional_lossy(&log)? else {
        return Ok(());
    };
    if CLOSED_TAIL_RE.is_match(&body) {
        return Ok(());
    }
    let outcome = if outcome == "ok" && OPEN_TAIL_RE.is_match(&body) {
        "missing review notes"
    } else {
        outcome
    };
    let line = if outcome == "ok" {
        format!("\n## closed {}\n", clock(now))
    } else {
        format!("\n## unfinished {outcome}\n")
    };
    write_atomic(&log, &(body + &line))?;
    Ok(())
}

/// The runtime closes the night even when the model did not.
pub fn close_dreaming_run(
    data_dir: &Path,
    date: &str,
    outcome: &str,
    now: DateTime<Local>,
    opts: Option<&MemoryOptions>,
) {
    let _ = close_dreaming_run_inner(data_dir, date, outcome, now, opts);
}

struct IndexFields {
    date: String,
    subject: String,
    state: String,
}

fn index_fields(line: &str) -> Option<IndexFields> {
    let parts: Vec<&str> = line.split('|').map(str::trim).collect();
    if parts.len() < 5 {
        return None;
    }
    let [date, hour, subject, state, _path, ..] = parts.as_slice() else {
        return None;
    };
    if !INDEX_DATE_RE.is_match(date) || !INDEX_HOUR_RE.is_match(hour) {
        return None;
    }
    if subject.is_empty() {
        return None;
    }
    Some(IndexFields {
        date: (*date).to_owned(),
        subject: (*subject).to_owned(),
        state: (*state).to_owned(),
    })
}

fn year_of(date: &str) -> Option<i32> {
    date.get(6..)?.parse::<i32>().ok()
}

fn compact_inner(
    data_dir: &Path,
    opts: Option<&MemoryOptions>,
    now: DateTime<Local>,
) -> Result<(), MemoryError> {
    let path = dreaming_index_path(data_dir, opts)?;
    let Some(body) = read_optional_lossy(&path)? else {
        return Ok(());
    };
    let mut kept: Vec<String> = Vec::new();
    let mut last_by_subject: HashMap<String, usize> = HashMap::new();
    for line in body
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
    {
        let Some(fields) = index_fields(line) else {
            kept.push(line.to_owned());
            continue;
        };
        let key = fields.subject.to_lowercase();
        if let Some(previous) = last_by_subject.get(&key).copied() {
            kept[previous].clear();
        }
        last_by_subject.insert(key, kept.len());
        kept.push(line.to_owned());
    }
    let mut compacted: Vec<String> = kept.into_iter().filter(|line| !line.is_empty()).collect();
    if compacted.len() > DREAMING_INDEX_MAX_LINES {
        let cutoff = now.year() - 1;
        let mut archived: Vec<(String, usize)> = Vec::new();
        let mut rest = Vec::new();
        for line in compacted {
            let fields = index_fields(&line);
            let archive = fields.as_ref().is_some_and(|fields| {
                year_of(&fields.date).is_some_and(|year| year < cutoff)
                    && matches!(fields.state.as_str(), "applied" | "rejected" | "idea")
            });
            if archive {
                let fields = fields.expect("checked fields");
                let month = fields.date[3..].to_owned();
                match archived.iter_mut().find(|(key, _)| *key == month) {
                    Some((_, count)) => *count += 1,
                    None => archived.push((month, 1)),
                }
            } else {
                rest.push(line);
            }
        }
        for (month, count) in archived {
            rest.push(format!(
                "01-{month} | 00:00 | archived-{month} | archived | index.md | {count} closed"
            ));
        }
        compacted = rest;
    }
    let mut next = compacted.join("\n");
    if !compacted.is_empty() {
        next.push('\n');
    }
    if next != body {
        write_atomic(&path, &next)?;
    }
    Ok(())
}

/// One line per item, the state carried by the latest line for that subject.
pub fn compact_dreaming_index(data_dir: &Path, opts: Option<&MemoryOptions>, now: DateTime<Local>) {
    let _ = compact_inner(data_dir, opts, now);
}
