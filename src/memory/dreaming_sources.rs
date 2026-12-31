use std::fs;
use std::path::Path;

use chrono::{DateTime, Local, LocalResult, TimeZone};

use super::MemoryError;
use super::dreaming_types::{DreamingNote, DreamingSources};
use super::journal::{
    JOURNAL_CUTOFF_HOUR, JOURNAL_CUTOFF_MINUTE, journal_path_for, journal_window_end,
    parse_journal_date, read_activity_window,
};
use super::loader::{MemoryOptions, memory_dir_for, memory_path_for, soul_path_for, user_path_for};
use super::path_util::{read_lossy, read_optional_lossy, relative_key};
use super::search::is_excluded_dir;

fn local_at(date: chrono::NaiveDate, hour: u32, minute: u32) -> Option<DateTime<Local>> {
    let naive = date.and_hms_opt(hour, minute, 0)?;
    Some(match Local.from_local_datetime(&naive) {
        LocalResult::Single(value) | LocalResult::Ambiguous(value, _) => value,
        LocalResult::None => Local.from_utc_datetime(&naive).with_timezone(&Local),
    })
}

pub(super) fn dreaming_window(date: &str) -> Option<(DateTime<Local>, DateTime<Local>)> {
    let day = parse_journal_date(date)?;
    Some((
        local_at(day, JOURNAL_CUTOFF_HOUR, JOURNAL_CUTOFF_MINUTE)?,
        journal_window_end(date)?,
    ))
}

fn collect_notes(root: &Path) -> Vec<DreamingNote> {
    let mut notes = Vec::new();
    let mut pending = vec![root.to_path_buf()];
    while let Some(current) = pending.pop() {
        let Ok(entries) = fs::read_dir(&current) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if is_excluded_dir(&name) || (current == root && name == "journal") {
                continue;
            }
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_dir() {
                pending.push(entry.path());
            } else if kind.is_file() && name.to_lowercase().ends_with(".md") {
                let Ok(content) = read_lossy(&entry.path()) else {
                    continue;
                };
                notes.push(DreamingNote {
                    path: relative_key(root, &entry.path()),
                    content,
                });
            }
        }
    }
    notes.sort_by(|a, b| a.path.cmp(&b.path));
    notes
}

pub(super) fn read_sources(
    data_dir: &Path,
    opts: Option<&MemoryOptions>,
    date: &str,
    index: Option<String>,
) -> Result<DreamingSources, MemoryError> {
    let journal = read_optional_lossy(&journal_path_for(data_dir, date, opts))?;
    let activity = dreaming_window(date)
        .and_then(|(start, end)| read_activity_window(data_dir, start, end).ok())
        .unwrap_or_default();
    let options = opts.cloned().unwrap_or_default();
    let notes = collect_notes(&memory_dir_for(data_dir, &options));
    let soul = read_optional_lossy(&soul_path_for(data_dir))?;
    let user = read_optional_lossy(&user_path_for(data_dir))?;
    let memory = read_optional_lossy(&memory_path_for(data_dir))?;
    Ok(DreamingSources {
        date: date.to_owned(),
        journal,
        activity,
        notes,
        soul,
        user,
        memory,
        index,
    })
}
