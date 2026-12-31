//! Deleted chats stay recoverable for a week. Removing or adding the row in `sessions` is the
//! single commit point of a delete or a restore; every other step can be repeated, and the next
//! start or hourly pass finishes whatever a crash left halfway.
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use rusqlite::OptionalExtension;

use super::archive::{
    ArchiveInfo, ArchiveMark, ItemKind, archive_file, chat_dir, mark_archive, read_info,
    read_items, remove_entry, return_chat, save_items, trash_dir, write_archive,
};
use super::events::{claim_default_events, has_live_events, return_events, take_events};
use super::files::{return_files, take_files};
use crate::routine::{
    NotificationInboxJob, RoutineError, SavedRoutine, delete_notification_inbox, load_routine_jobs,
    read_raw_state, restore_routines, routine_jobs_file, take_routines,
};
use crate::session::{SessionError, SessionErrorCode, SessionStore};
use crate::storage::StorageError;
use crate::tools::todo::{
    TodoError, TodoItem, TodoStore, load_todo_items, save_todo_items, todo_items_file,
};

pub const KEEP_MS: i64 = 7 * 86_400_000;
/// Hourly pass over the trash to finish interrupted work and erase expired chats.
pub const PASS_MS: u64 = 3_600_000;

static TRASH_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeletedChat {
    pub id: String,
    pub name: String,
    pub deleted_at: String,
    pub purge_at: String,
}

fn lock() -> MutexGuard<'static, ()> {
    TRASH_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn iso(millis: i64) -> String {
    chrono::DateTime::from_timestamp_millis(millis)
        .map(|instant| instant.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .unwrap_or_default()
}

fn data_dir(store: &SessionStore) -> Result<PathBuf, SessionError> {
    store.data_dir().map(Path::to_path_buf).ok_or_else(|| {
        SessionError::Storage(StorageError::Schema(
            "trash requires an on-disk data directory".to_owned(),
        ))
    })
}

fn entries(data_dir: &Path) -> Vec<String> {
    let Ok(read) = fs::read_dir(trash_dir(data_dir)) else {
        return Vec::new();
    };
    read.flatten()
        .filter_map(|entry| entry.file_name().to_str().map(str::to_owned))
        .collect()
}

/// A chat that is really in the trash; `id` comes from a request, so it must match an entry.
fn find(store: &SessionStore, data_dir: &Path, id: &str) -> Result<ArchiveInfo, SessionError> {
    if entries(data_dir).iter().any(|entry| entry == id)
        && archive_file(data_dir, id).is_file()
        && !store.session_exists(id)?
    {
        return read_info(data_dir, id);
    }
    Err(SessionError::refused(
        SessionErrorCode::NotFound,
        format!("Deleted session not found: {id}"),
    ))
}

fn routine_error(error: RoutineError) -> SessionError {
    SessionError::Storage(StorageError::Schema(error.to_string()))
}

fn todo_error(error: TodoError) -> SessionError {
    SessionError::Storage(StorageError::Schema(error.to_string()))
}

fn bound_routines(data_dir: &Path, id: &str) -> Result<Vec<SavedRoutine>, SessionError> {
    let records = load_routine_jobs(data_dir).map_err(routine_error)?;
    let mut saved = Vec::new();
    for record in records {
        if record.session_id.as_deref() == Some(id) && !record.is_system() {
            let state = read_raw_state(data_dir, &record.name).map_err(routine_error)?;
            saved.push(SavedRoutine { record, state });
        }
    }
    Ok(saved)
}

/// Copies first and removes after, so a crash between the two keeps the routines recoverable.
fn archive_routines(data_dir: &Path, id: &str) -> Result<(), SessionError> {
    let snapshot = bound_routines(data_dir, id)?;
    if snapshot.is_empty() {
        return Ok(());
    }
    save_routine_items(data_dir, id, snapshot)?;
    let taken = take_routines(data_dir, id).map_err(routine_error)?;
    save_routine_items(data_dir, id, taken)
}

fn save_routine_items(
    data_dir: &Path,
    id: &str,
    items: Vec<SavedRoutine>,
) -> Result<(), SessionError> {
    let items: Vec<(String, SavedRoutine)> = items
        .into_iter()
        .map(|item| (item.record.name.clone(), item))
        .collect();
    save_items(data_dir, id, ItemKind::Routine, &items)
}

fn archive_todos(data_dir: &Path, id: &str) -> Result<(), SessionError> {
    let TodoStore { next_id, items } = load_todo_items(data_dir).map_err(todo_error)?;
    let (taken, kept): (Vec<TodoItem>, Vec<TodoItem>) = items
        .into_iter()
        .partition(|item| item.session_id.as_deref().map(str::trim) == Some(id));
    if taken.is_empty() {
        return Ok(());
    }
    let archived: Vec<(String, TodoItem)> = taken
        .iter()
        .map(|item| (item.id.clone(), item.clone()))
        .collect();
    save_items(data_dir, id, ItemKind::Todo, &archived)?;
    save_todo_items(
        data_dir,
        &TodoStore {
            next_id,
            items: kept,
        },
    )
    .map_err(todo_error)
}

fn restore_todos(data_dir: &Path, id: &str) -> Result<(), SessionError> {
    let items: Vec<TodoItem> = read_items(data_dir, id, ItemKind::Todo)?;
    if items.is_empty() {
        return Ok(());
    }
    let mut store = load_todo_items(data_dir).map_err(todo_error)?;
    let mut present: HashSet<String> = store.items.iter().map(|item| item.id.clone()).collect();
    for item in items {
        if present.insert(item.id.clone()) {
            store.items.push(item);
        }
    }
    save_todo_items(data_dir, &store).map_err(todo_error)
}

fn finish_delete(store: &SessionStore, data_dir: &Path, id: &str) -> Result<(), SessionError> {
    take_events(data_dir, id)?;
    archive_routines(data_dir, id)?;
    archive_todos(data_dir, id)?;
    take_files(
        store,
        data_dir,
        id,
        &[routine_jobs_file(data_dir), todo_items_file(data_dir)],
    )?;
    mark_archive(data_dir, id, ArchiveMark::Settled)
}

fn finish_restore(
    store: &SessionStore,
    data_dir: &Path,
    id: &str,
    profile_exists: &dyn Fn(&str) -> bool,
) -> Result<(), SessionError> {
    return_chat(store, data_dir, id, profile_exists)?;
    return_files(data_dir, id)?;
    return_events(data_dir, id)?;
    let routines: Vec<SavedRoutine> = read_items(data_dir, id, ItemKind::Routine)?;
    restore_routines(data_dir, &routines).map_err(routine_error)?;
    restore_todos(data_dir, id)?;
    remove_entry(&chat_dir(data_dir, id))
}

fn purge(data_dir: &Path, id: &str) -> Result<(), SessionError> {
    let routines: Vec<SavedRoutine> = read_items(data_dir, id, ItemKind::Routine)?;
    for item in &routines {
        if item.record.notifications.is_some() {
            delete_notification_inbox(data_dir, &NotificationInboxJob::from_job(&item.record))
                .map_err(routine_error)?;
        }
    }
    remove_entry(&chat_dir(data_dir, id))
}

/// What fails after the commit point is retried by the next pass instead of failing the request.
fn settle(action: &str, id: &str, result: Result<(), SessionError>) {
    if let Err(error) = result {
        crate::log_warn!("[trash] {action} of {id} is incomplete and will be retried: {error}");
    }
}

pub fn delete_chat(store: &SessionStore, id: &str) -> Result<(String, String), SessionError> {
    let data_dir = data_dir(store)?;
    let _guard = lock();
    if archive_file(&data_dir, id).is_file() && store.session_exists(id)? {
        let info = read_info(&data_dir, id)?;
        if info.restoring {
            finish_restore(store, &data_dir, id, &|_| true)?;
        }
    }
    let result = store.delete_session_with(id, |db| {
        let is_default: i64 = db
            .query_row(
                "SELECT is_default FROM sessions WHERE id = ?1",
                [id],
                |row| row.get(0),
            )
            .optional()?
            .unwrap_or(0);
        if is_default == 1 {
            claim_default_events(&data_dir, id)?;
        }
        write_archive(db, &data_dir, id, now_ms())?;
        Ok(())
    })?;
    settle("delete", id, finish_delete(store, &data_dir, id));
    Ok(result)
}

pub fn list_deleted_chats(store: &SessionStore) -> Result<Vec<DeletedChat>, SessionError> {
    let data_dir = data_dir(store)?;
    let _guard = lock();
    let mut infos: Vec<ArchiveInfo> = entries(&data_dir)
        .into_iter()
        .filter_map(|id| find(store, &data_dir, &id).ok())
        .collect();
    infos.sort_by(|left, right| right.deleted_at.cmp(&left.deleted_at));
    Ok(infos
        .into_iter()
        .map(|info| DeletedChat {
            id: info.id,
            name: info.name,
            deleted_at: iso(info.deleted_at),
            purge_at: iso(info.deleted_at + KEEP_MS),
        })
        .collect())
}

pub fn restore_chat(
    store: &SessionStore,
    id: &str,
) -> Result<kou_protocol::SessionInfo, SessionError> {
    restore_chat_with(store, id, |_| true)
}

pub fn restore_chat_with<F>(
    store: &SessionStore,
    id: &str,
    profile_exists: F,
) -> Result<kou_protocol::SessionInfo, SessionError>
where
    F: Fn(&str) -> bool,
{
    let data_dir = data_dir(store)?;
    let _guard = lock();
    find(store, &data_dir, id)?;
    mark_archive(&data_dir, id, ArchiveMark::Restoring)?;
    settle(
        "restore",
        id,
        finish_restore(store, &data_dir, id, &profile_exists),
    );
    store.session(id)?.ok_or_else(|| {
        SessionError::Storage(StorageError::Schema(format!(
            "Session {id} could not be restored"
        )))
    })
}

pub fn purge_chat(store: &SessionStore, id: &str) -> Result<(), SessionError> {
    let data_dir = data_dir(store)?;
    let _guard = lock();
    find(store, &data_dir, id)?;
    purge(&data_dir, id)
}

/// Finishes interrupted deletes and restores, and erases what has been in the trash for a week.
pub fn sweep_trash(store: &SessionStore, now: i64) -> Result<(), SessionError> {
    let Some(data_dir) = store.data_dir().map(Path::to_path_buf) else {
        return Ok(());
    };
    let _guard = lock();
    for id in entries(&data_dir) {
        let outcome = (|| -> Result<(), SessionError> {
            let archive = archive_file(&data_dir, &id);
            if !archive.is_file() {
                return remove_entry(&chat_dir(&data_dir, &id));
            }
            let info = read_info(&data_dir, &id)?;
            if info.restoring {
                return finish_restore(store, &data_dir, &id, &|_| true);
            }
            // The delete never reached its commit point: the live chat is the complete one.
            if store.session_exists(&id)? {
                return remove_entry(&chat_dir(&data_dir, &id));
            }
            if !info.settled || has_live_events(&data_dir, &id)? {
                finish_delete(store, &data_dir, &id)?;
            }
            if info.deleted_at + KEEP_MS <= now {
                purge(&data_dir, &id)?;
            }
            Ok(())
        })();
        settle("cleanup", &id, outcome);
    }
    Ok(())
}

pub fn start_trash(store: Arc<SessionStore>) {
    if store.data_dir().is_none() {
        return;
    }
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    handle.spawn(async move {
        loop {
            let worker = store.clone();
            let _ = tokio::task::spawn_blocking(move || {
                let _ = sweep_trash(&worker, now_ms());
            })
            .await;
            tokio::time::sleep(Duration::from_millis(PASS_MS)).await;
        }
    });
}
