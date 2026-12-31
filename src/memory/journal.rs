// Activity reports stay outside the searchable journal. The nightly close assembles them,
// for a 24-hour window ending at 03:50, without calling a model.
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use chrono::{DateTime, Datelike, Duration, Local, LocalResult, NaiveDate, TimeZone, Timelike};
use regex::Regex;

use crate::atomic::write_atomic;
use crate::session::SessionStore;

use super::loader::{MemoryOptions, journal_dir_for, profile_dir};
use super::path_util::read_optional_lossy;
use super::{MemoryError, lock_fs};

pub const JOURNAL_CUTOFF_HOUR: u32 = 3;
pub const JOURNAL_CUTOFF_MINUTE: u32 = 50;

fn format_date(date: NaiveDate) -> String {
    format!("{:02}-{:02}-{:04}", date.day(), date.month(), date.year())
}

pub fn local_date(d: DateTime<Local>) -> String {
    let local = crate::util::timezone::to_local(d.with_timezone(&chrono::Utc));
    format_date(local.date_naive())
}

pub fn local_time(d: DateTime<Local>) -> String {
    let local = crate::util::timezone::to_local(d.with_timezone(&chrono::Utc));
    format!("{:02}:{:02}", local.hour(), local.minute())
}

/// Parses the journal's dd-mm-yyyy date as a local calendar date.
pub fn parse_journal_date(date: &str) -> Option<NaiveDate> {
    let parts: Vec<&str> = date.split('-').collect();
    if parts.len() != 3
        || parts[0].len() != 2
        || parts[1].len() != 2
        || parts[2].len() != 4
        || !parts
            .iter()
            .all(|part| part.chars().all(|c| c.is_ascii_digit()))
    {
        return None;
    }
    let day: u32 = parts[0].parse().ok()?;
    let month: u32 = parts[1].parse().ok()?;
    let year: i32 = parts[2].parse().ok()?;
    NaiveDate::from_ymd_opt(year, month, day)
}

fn local_datetime(date: NaiveDate, hour: u32, minute: u32) -> DateTime<Local> {
    let naive = date.and_hms_opt(hour, minute, 0).expect("valid time");
    match Local.from_local_datetime(&naive) {
        LocalResult::Single(dt) => dt,
        LocalResult::Ambiguous(earliest, _) => earliest,
        LocalResult::None => Local.from_utc_datetime(&naive).with_timezone(&Local),
    }
}

/// Latest 03:50 cutoff at or before now: the end of the newest closed journal window.
pub fn latest_journal_cutoff(now: DateTime<Local>) -> DateTime<Local> {
    let today = local_datetime(now.date_naive(), JOURNAL_CUTOFF_HOUR, JOURNAL_CUTOFF_MINUTE);
    if now >= today {
        today
    } else {
        local_datetime(
            now.date_naive() - Duration::days(1),
            JOURNAL_CUTOFF_HOUR,
            JOURNAL_CUTOFF_MINUTE,
        )
    }
}

/// A journal dated dd-mm-yyyy covers from that date at 03:50 to the next day at 03:50.
pub fn journal_window_end(date: &str) -> Option<DateTime<Local>> {
    let day = parse_journal_date(date)?;
    let next = day.checked_add_signed(Duration::days(1))?;
    Some(local_datetime(
        next,
        JOURNAL_CUTOFF_HOUR,
        JOURNAL_CUTOFF_MINUTE,
    ))
}

pub fn journal_path_for(data_dir: &Path, date: &str, opts: Option<&MemoryOptions>) -> PathBuf {
    let options = opts.cloned().unwrap_or_default();
    journal_dir_for(data_dir, &options).join(format!("{date}.md"))
}

pub fn activity_path_for(data_dir: &Path, date: &str, _opts: Option<&MemoryOptions>) -> PathBuf {
    profile_dir(data_dir)
        .join("activity")
        .join(format!("{date}.md"))
}

/// Report text cannot open a block or add metadata, in the activity file or in the journal.
pub(crate) fn inert_body(text: &str) -> String {
    let escaped = text.replace("<!--", "&lt;!--");
    escaped
        .split('\n')
        .map(|line| {
            let bytes = line.as_bytes();
            let is_block = bytes.len() >= 9
                && bytes.starts_with(b"## ")
                && bytes[3].is_ascii_digit()
                && bytes[4].is_ascii_digit()
                && matches!(bytes[5], b':' | b'-')
                && bytes[6].is_ascii_digit()
                && bytes[7].is_ascii_digit();
            if is_block {
                format!("\\{line}")
            } else {
                line.to_owned()
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActivityEntry {
    pub at: DateTime<Local>,
    pub date: String,
    pub time: String,
    pub key: Option<String>,
    pub session_id: Option<String>,
    pub routine: Option<String>,
    pub source: Option<String>,
    pub body: String,
}

static HEADER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^## (\d{2}):(\d{2})[ \t]*$").expect("activity header regex"));
static COMMENT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^<!--\s*(.*?)\s*-->$").expect("comment regex"));
static SESSION_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^session:(.+)$").expect("session regex"));
static ROUTINE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^routine:(.+)$").expect("routine regex"));
static SOURCE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^source:(.+)$").expect("source regex"));

/// Reads the blocks of one activity file: `## HH:MM`, comment metadata, then the report body.
pub fn parse_activity_file(raw: &str, date: &str) -> Vec<ActivityEntry> {
    let Some(midnight) = parse_journal_date(date) else {
        return Vec::new();
    };
    let normalized = raw.replace("\r\n", "\n");
    let lines: Vec<&str> = normalized.split('\n').collect();
    let headers: Vec<(usize, String, String)> = lines
        .iter()
        .enumerate()
        .filter_map(|(index, line)| {
            HEADER_RE
                .captures(line)
                .map(|capture| (index, capture[1].to_owned(), capture[2].to_owned()))
        })
        .collect();
    let mut entries = Vec::new();
    for (index, (line_index, hour, minute)) in headers.iter().enumerate() {
        let end_line = headers
            .get(index + 1)
            .map(|(next, _, _)| *next)
            .unwrap_or(lines.len());
        let mut block_lines = &lines[line_index + 1..end_line];
        while block_lines.first().is_some_and(|line| line.is_empty()) {
            block_lines = &block_lines[1..];
        }
        let mut position = 0;
        let mut key: Option<String> = None;
        let mut session_id: Option<String> = None;
        let mut routine: Option<String> = None;
        let mut source: Option<String> = None;
        while position < block_lines.len() {
            let line = block_lines[position].trim();
            if line.is_empty() {
                position += 1;
                continue;
            }
            let Some(marker) = COMMENT_RE.captures(line) else {
                break;
            };
            let tag = &marker[1];
            if let Some(value) = SESSION_RE.captures(tag) {
                session_id = Some(value[1].trim().to_owned());
            } else if let Some(value) = ROUTINE_RE.captures(tag) {
                routine = Some(value[1].trim().to_owned());
            } else if let Some(value) = SOURCE_RE.captures(tag) {
                source = Some(value[1].trim().to_owned());
            } else if key.is_none() {
                key = Some(tag.to_owned());
            }
            position += 1;
        }
        let body = block_lines[position..].join("\n").trim().to_owned();
        if body.is_empty() {
            continue;
        }
        let parsed_hour: u32 = hour.parse().unwrap_or(0);
        let parsed_minute: u32 = minute.parse().unwrap_or(0);
        let at = if let Some(time) = chrono::NaiveTime::from_hms_opt(parsed_hour, parsed_minute, 0)
        {
            match Local.from_local_datetime(&midnight.and_time(time)) {
                LocalResult::Single(dt) | LocalResult::Ambiguous(dt, _) => dt,
                LocalResult::None => local_datetime(midnight, parsed_hour, parsed_minute),
            }
        } else {
            local_datetime(midnight, 0, 0)
        };
        entries.push(ActivityEntry {
            at,
            date: date.to_owned(),
            time: format!("{hour:02}:{minute:02}"),
            key,
            session_id: session_id.filter(|value| !value.is_empty()),
            routine: routine.filter(|value| !value.is_empty()),
            source: source.filter(|value| !value.is_empty()),
            body,
        });
    }
    entries
}

/// Every activity block whose local timestamp falls inside [start, end).
pub fn read_activity_window(
    data_dir: &Path,
    start: DateTime<Local>,
    end: DateTime<Local>,
) -> Result<Vec<ActivityEntry>, MemoryError> {
    let mut entries = Vec::new();
    let last = end - Duration::milliseconds(1);
    let mut cursor = start.date_naive();
    while cursor <= last.date_naive() {
        let date = format_date(cursor);
        let raw =
            read_optional_lossy(&activity_path_for(data_dir, &date, None))?.unwrap_or_default();
        if !raw.is_empty() {
            for entry in parse_activity_file(&raw, &date) {
                if entry.at >= start && entry.at < end {
                    entries.push(entry);
                }
            }
        }
        let Some(next) = cursor.checked_add_signed(Duration::days(1)) else {
            break;
        };
        cursor = next;
    }
    entries.sort_by_key(|entry| entry.at);
    Ok(entries)
}

/// Older reports predate the source/routine markers; their body still names the origin.
fn entry_origin(entry: &ActivityEntry) -> (Option<String>, String) {
    if entry.routine.is_some() || entry.source.is_some() {
        return (
            entry.routine.clone(),
            entry
                .source
                .clone()
                .unwrap_or_else(|| "activity".to_owned()),
        );
    }
    static LEGACY_ORIGIN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^\[(routine|notification):([^\]\s]+)\]").expect("legacy origin regex")
    });
    if let Some(capture) = LEGACY_ORIGIN.captures(&entry.body) {
        return (Some(capture[2].to_owned()), capture[1].to_owned());
    }
    if entry.body.starts_with("[dreaming]") {
        return (Some("dreaming".to_owned()), "routine".to_owned());
    }
    if entry.body.starts_with("[review]") {
        return (None, "self-review".to_owned());
    }
    if entry.body.starts_with("[chat]") {
        return (None, "chat".to_owned());
    }
    if entry
        .key
        .as_deref()
        .is_some_and(|key| key.starts_with("execution outcomes:"))
    {
        return (None, "routine".to_owned());
    }
    (None, "activity".to_owned())
}

fn render_entry(entry: &ActivityEntry, sessions: &HashMap<String, String>) -> String {
    let (routine, source) = entry_origin(entry);
    let session_text = match &entry.session_id {
        None => "—".to_owned(),
        Some(id) => match sessions.get(id) {
            Some(name) if !name.is_empty() && name != id => format!("{name} ({id})"),
            _ => id.clone(),
        },
    };
    format!(
        "## {} {}\n\nsession: {session_text} · routine: {} · source: {source}\n\n{}",
        entry.date,
        entry.time,
        routine.as_deref().unwrap_or("—"),
        inert_body(&entry.body)
    )
}

#[derive(Debug, Clone)]
pub struct PublishJournalDayOptions {
    pub data_dir: PathBuf,
    pub date: String,
    pub start: DateTime<Local>,
    pub end: DateTime<Local>,
    pub memory_opts: Option<MemoryOptions>,
    pub offline: bool,
}

/// Writes the journal of one date from the activity entries inside its window.
pub fn publish_journal_day(options: &PublishJournalDayOptions) -> Result<String, MemoryError> {
    let path = journal_path_for(
        &options.data_dir,
        &options.date,
        options.memory_opts.as_ref(),
    );
    let _guard = lock_fs();
    let existing = read_optional_lossy(&path)?.unwrap_or_default();
    if !existing.trim().is_empty() {
        return Ok(existing);
    }
    let db = crate::storage::open_db(&options.data_dir)
        .map_err(|error| MemoryError::Other(error.to_string()))?;
    let store = SessionStore::open(db);
    let sessions: HashMap<String, String> = store
        .list_sessions()
        .map_err(|error| MemoryError::Other(error.to_string()))?
        .into_iter()
        .map(|session| (session.id, session.name))
        .collect();
    let entries = read_activity_window(&options.data_dir, options.start, options.end)?
        .into_iter()
        .filter(|entry| {
            entry
                .session_id
                .as_ref()
                .is_none_or(|id| sessions.contains_key(id))
        })
        .collect::<Vec<_>>();
    let content = if entries.is_empty() {
        let note = if options.offline {
            "Kou was offline. No activity."
        } else {
            "No activity recorded."
        };
        format!("# Journal\n\n{note}\n")
    } else {
        let blocks: Vec<String> = entries
            .iter()
            .map(|entry| render_entry(entry, &sessions))
            .collect();
        let window = format!(
            "{} {} -> {} {}",
            local_date(options.start),
            local_time(options.start),
            local_date(options.end),
            local_time(options.end)
        );
        format!(
            "# Journal\n\n<!-- window {window} -->\n\n{}\n",
            blocks.join("\n\n")
        )
    };
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    write_atomic(&path, &content)?;
    Ok(content)
}
