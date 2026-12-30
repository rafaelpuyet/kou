//! Files of a deleted chat: only the folders the server itself writes uploads and call audio to.
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use regex::Regex;
use rusqlite::Connection;

use super::archive::{chat_dir, open_archive};
use super::events::events_file;
use crate::session::{SessionError, SessionStore};
use crate::storage::StorageError;

const FOLDERS: &[&str] = &["inbox", "calls", "push/voice-uploads"];
const RECEIPTS: &str = "push/voice-uploads";

fn io(error: std::io::Error) -> SessionError {
    SessionError::Storage(StorageError::Io(error))
}

fn join_folder(base: &Path, folder: &str) -> PathBuf {
    folder
        .split('/')
        .fold(base.to_path_buf(), |path, part| path.join(part))
}

fn list(dir: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            path.is_file()
                .then(|| path.file_name()?.to_str().map(str::to_owned))
                .flatten()
        })
        .collect()
}

fn move_file(from: &Path, to: &Path, name: &str) -> Result<(), SessionError> {
    if to.join(name).exists() {
        return Ok(());
    }
    fs::create_dir_all(to).map_err(io)?;
    fs::rename(from.join(name), to.join(name)).map_err(io)?;
    Ok(())
}

fn stamp_regex() -> &'static Regex {
    static STAMP: OnceLock<Regex> = OnceLock::new();
    STAMP.get_or_init(|| {
        Regex::new(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{16,32}")
            .expect("stamp regex")
    })
}

/// Managed files start with a random stamp, which is what any text that mentions one repeats.
pub fn stamps_in(text: &str) -> Vec<String> {
    stamp_regex()
        .find_iter(text)
        .map(|found| found.as_str().to_owned())
        .collect()
}

fn collect(db: &Connection, into: &mut HashSet<String>, sql: &str) -> Result<(), SessionError> {
    let mut statement = db.prepare(sql)?;
    let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
    for row in rows {
        for stamp in stamps_in(&row?) {
            into.insert(stamp);
        }
    }
    Ok(())
}

fn archived_stamps(data_dir: &Path, id: &str) -> Result<HashSet<String>, SessionError> {
    let archive = open_archive(data_dir, id)?;
    let mut stamps = HashSet::new();
    collect(
        &archive,
        &mut stamps,
        "SELECT body FROM push_events WHERE (instr(body, 'inbox') OR kind = 'call')",
    )?;
    collect(
        &archive,
        &mut stamps,
        "SELECT content || ' ' || coalesce(raw, '') FROM messages WHERE (instr(content, 'inbox') OR instr(raw, 'inbox'))",
    )?;
    Ok(stamps)
}

/// Files that another chat, a saved record or anything else live still mentions.
fn live_stamps(
    store: &SessionStore,
    data_dir: &Path,
    json_files: &[PathBuf],
) -> Result<HashSet<String>, SessionError> {
    let mut stamps = store.with_connection(|db| {
        let mut stamps = HashSet::new();
        collect(
            db,
            &mut stamps,
            "SELECT content || ' ' || coalesce(raw, '') FROM messages
             WHERE agent IN (SELECT id FROM sessions)
             AND (instr(content, 'inbox') OR instr(raw, 'inbox'))",
        )?;
        collect(
            db,
            &mut stamps,
            "SELECT content || ' ' || context FROM records
             WHERE instr(content, 'inbox') OR instr(context, 'inbox')",
        )?;
        Ok(stamps)
    })?;
    let events = events_file(data_dir);
    if events.is_file() {
        let db = Connection::open(&events)?;
        db.execute_batch("PRAGMA busy_timeout = 5000")?;
        collect(
            &db,
            &mut stamps,
            "SELECT body FROM events WHERE (instr(body, 'inbox') OR kind = 'call')",
        )?;
    }
    for file in json_files {
        if let Ok(text) = fs::read_to_string(file) {
            stamps.extend(stamps_in(&text));
        }
    }
    Ok(stamps)
}

/// An audio still being transcribed belongs to the chat too: its receipt travels with it.
fn take_receipts(data_dir: &Path, id: &str, own: &mut HashSet<String>) -> Result<(), SessionError> {
    let live = join_folder(data_dir, RECEIPTS);
    let kept = join_folder(&chat_dir(data_dir, id), RECEIPTS);
    for name in list(&live) {
        let Ok(text) = fs::read_to_string(live.join(&name)) else {
            continue;
        };
        let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) else {
            continue;
        };
        if value.get("sessionId").and_then(serde_json::Value::as_str) == Some(id) {
            move_file(&live, &kept, &name)?;
        }
    }
    for name in list(&kept) {
        let text = fs::read_to_string(kept.join(&name)).unwrap_or_default();
        own.extend(stamps_in(&format!("{name}{text}")));
    }
    Ok(())
}

pub(super) fn take_files(
    store: &SessionStore,
    data_dir: &Path,
    id: &str,
    json_files: &[PathBuf],
) -> Result<(), SessionError> {
    let mut own = archived_stamps(data_dir, id)?;
    take_receipts(data_dir, id, &mut own)?;
    let stamp_of = |name: &str| stamps_in(name).into_iter().next().unwrap_or_default();
    let mut found = Vec::new();
    for folder in ["inbox", "calls"] {
        for name in list(&join_folder(data_dir, folder)) {
            let stamp = stamp_of(&name);
            if !stamp.is_empty() && own.contains(&stamp) {
                found.push((folder, name, stamp));
            }
        }
    }
    if found.is_empty() {
        return Ok(());
    }
    let elsewhere = live_stamps(store, data_dir, json_files)?;
    for (folder, name, stamp) in found {
        if !elsewhere.contains(&stamp) {
            move_file(
                &join_folder(data_dir, folder),
                &join_folder(&chat_dir(data_dir, id), folder),
                &name,
            )?;
        }
    }
    Ok(())
}

pub(super) fn return_files(data_dir: &Path, id: &str) -> Result<(), SessionError> {
    for folder in FOLDERS {
        let kept = join_folder(&chat_dir(data_dir, id), folder);
        let target = join_folder(data_dir, folder);
        for name in list(&kept) {
            move_file(&kept, &target, &name)?;
        }
    }
    Ok(())
}
