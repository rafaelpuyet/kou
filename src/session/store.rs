//! Named chat sessions. Every session is an equal clone of the base agent: same prompt, tools
//! and shared memory; only the conversation context is its own.
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use kou_protocol::SessionInfo;
use rusqlite::{Connection, OptionalExtension, params};

use super::types::{
    DEFAULT_SESSION_NAME, LEGACY_SESSION_ID, SessionError, SessionErrorCode, info_of,
    new_session_id, normalize_name, now_iso,
};
use crate::config::model_profiles::is_valid_model_profile_id;
use crate::storage::StorageError;

pub struct SessionStore {
    pub(super) db: Mutex<Connection>,
    data_dir: Option<PathBuf>,
}

impl std::fmt::Debug for SessionStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SessionStore")
    }
}

fn connection_data_dir(db: &Connection) -> Option<PathBuf> {
    let mut statement = db.prepare("PRAGMA database_list").ok()?;
    let rows = statement
        .query_map([], |row| {
            Ok((row.get::<_, String>(1)?, row.get::<_, String>(2)?))
        })
        .ok()?;
    let mut data_dir = None;
    for row in rows.flatten() {
        if row.0 == "main" && !row.1.is_empty() {
            data_dir = Path::new(&row.1).parent().map(Path::to_path_buf);
        }
    }
    data_dir
}

impl SessionStore {
    pub fn open(db: Connection) -> Self {
        let data_dir = connection_data_dir(&db);
        SessionStore {
            db: Mutex::new(db),
            data_dir,
        }
    }

    pub fn in_memory() -> Result<Self, StorageError> {
        let mut db = Connection::open_in_memory()?;
        crate::storage::ensure_migrations_default(&mut db, std::path::Path::new(":memory:"))?;
        Ok(SessionStore::open(db))
    }

    /// Folder holding `kou.db`; absent for in-memory stores.
    pub fn data_dir(&self) -> Option<&Path> {
        self.data_dir.as_deref()
    }

    pub(super) fn with<T>(
        &self,
        run: impl FnOnce(&Connection) -> Result<T, SessionError>,
    ) -> Result<T, SessionError> {
        let db = self.db.lock().expect("session store");
        run(&db)
    }

    /// Runs SQL against the live database while the store lock is held, for trash archive copies.
    pub(crate) fn with_connection<T>(
        &self,
        run: impl FnOnce(&Connection) -> Result<T, SessionError>,
    ) -> Result<T, SessionError> {
        self.with(run)
    }

    /// Checks the registry without creating a default session as a side effect.
    pub fn session_exists(&self, id: &str) -> Result<bool, SessionError> {
        self.with(|db| {
            let found: Option<i64> = db
                .query_row("SELECT 1 FROM sessions WHERE id = ?1", [id], |row| {
                    row.get(0)
                })
                .optional()?;
            Ok(found.is_some())
        })
    }

    /// Creates the migrated default session on first boot and guarantees exactly one default.
    pub fn ensure_sessions(&self) -> Result<Vec<SessionInfo>, SessionError> {
        if let Some(dir) = &self.data_dir {
            let marker = dir.join(".sqlite-migration-ok");
            if !marker.exists() {
                let content = format!("{} agents=\n", now_iso());
                let _ = crate::atomic::write_atomic(&marker, &content);
            }
        }
        self.with(|db| {
            let now = now_iso();
            let count: i64 = db.query_row("SELECT COUNT(*) FROM sessions", [], |row| row.get(0))?;
            if count == 0 {
                db.execute(
                    "INSERT INTO sessions(id, name, is_default, created_at, last_at) VALUES (?1, ?2, 1, ?3, ?3)",
                    params![LEGACY_SESSION_ID, DEFAULT_SESSION_NAME, now],
                )?;
            } else {
                let has_default: Option<i64> = db
                    .query_row("SELECT 1 FROM sessions WHERE is_default = 1 LIMIT 1", [], |row| row.get(0))
                    .optional()?;
                if has_default.is_none() {
                    let oldest: Option<String> = db
                        .query_row("SELECT id FROM sessions ORDER BY created_at, rowid LIMIT 1", [], |row| row.get(0))
                        .optional()?;
                    if let Some(id) = oldest {
                        db.execute("UPDATE sessions SET is_default = 1 WHERE id = ?1", [id])?;
                    }
                }
            }
            let sessions = self.list(db)?;
            Ok(sessions)
        })
    }

    fn list(&self, db: &Connection) -> Result<Vec<SessionInfo>, StorageError> {
        let mut statement = db.prepare(
            "SELECT id, name, is_default, created_at, last_at, model_profile
             FROM sessions ORDER BY created_at, rowid",
        )?;
        let rows = statement
            .query_map([], row_to_info)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn list_sessions(&self) -> Result<Vec<SessionInfo>, SessionError> {
        self.ensure_sessions()
    }

    pub fn session(&self, id: &str) -> Result<Option<SessionInfo>, SessionError> {
        self.ensure_sessions()?;
        self.with(|db| {
            let info = db
                .query_row(
                    "SELECT id, name, is_default, created_at, last_at, model_profile FROM sessions WHERE id = ?1",
                    [id],
                    row_to_info,
                )
                .optional()?;
            Ok(info)
        })
    }

    pub fn default_session(&self) -> Result<SessionInfo, SessionError> {
        self.ensure_sessions()?;
        self.with(|db| {
            db.query_row(
                "SELECT id, name, is_default, created_at, last_at, model_profile
                 FROM sessions WHERE is_default = 1 ORDER BY created_at, rowid LIMIT 1",
                [],
                row_to_info,
            )
            .optional()?
            .ok_or_else(|| SessionError::refused(SessionErrorCode::NotFound, "No default session"))
        })
    }

    pub fn default_session_id(&self) -> Result<String, SessionError> {
        self.default_session().map(|session| session.id)
    }

    /// Resolves a requested session id to a real one: omitted or blank means the default.
    pub fn resolve_session_id(&self, id: Option<&str>) -> Result<String, SessionError> {
        if let Some(wanted) = id.map(str::trim).filter(|id| !id.is_empty()) {
            return self
                .session(wanted)?
                .map(|session| session.id)
                .ok_or_else(|| {
                    SessionError::refused(
                        SessionErrorCode::NotFound,
                        format!("Session not found: {wanted}"),
                    )
                });
        }
        self.default_session_id()
    }

    pub fn create_session(&self, raw_name: &str) -> Result<SessionInfo, SessionError> {
        self.ensure_sessions()?;
        let name = normalize_name(raw_name)?;
        self.with(|db| {
            self.assert_unique_name(db, &name, None)?;
            let now = now_iso();
            let id = new_session_id();
            db.execute(
                "INSERT INTO sessions(id, name, is_default, created_at, last_at) VALUES (?1, ?2, 0, ?3, ?3)",
                params![id, name, now],
            )?;
            Ok(info_of(id, name, false, now.clone(), now, None))
        })
    }

    pub fn rename_session(&self, id: &str, raw_name: &str) -> Result<SessionInfo, SessionError> {
        self.ensure_sessions()?;
        let name = normalize_name(raw_name)?;
        self.with(|db| {
            let existing: Option<SessionInfo> = db
                .query_row(
                    "SELECT id, name, is_default, created_at, last_at, model_profile FROM sessions WHERE id = ?1",
                    [id],
                    row_to_info,
                )
                .optional()?;
            let existing = existing
                .ok_or_else(|| SessionError::refused(SessionErrorCode::NotFound, format!("Session not found: {id}")))?;
            self.assert_unique_name(db, &name, Some(id))?;
            db.execute("UPDATE sessions SET name = ?1 WHERE id = ?2", params![name, id])?;
            Ok(SessionInfo { name, ..existing })
        })
    }

    /// Assigns a named model profile id to one chat session; "" clears it back to the default.
    pub fn set_session_profile(
        &self,
        id: &str,
        raw_profile: &str,
    ) -> Result<SessionInfo, SessionError> {
        self.ensure_sessions()?;
        let profile = raw_profile.trim();
        if !profile.is_empty() && !is_valid_model_profile_id(profile) {
            return Err(SessionError::refused(
                SessionErrorCode::InvalidName,
                format!("Invalid model profile id: {profile}"),
            ));
        }
        self.with(|db| {
            let existing: Option<SessionInfo> = db
                .query_row(
                    "SELECT id, name, is_default, created_at, last_at, model_profile FROM sessions WHERE id = ?1",
                    [id],
                    row_to_info,
                )
                .optional()?;
            let existing = existing
                .ok_or_else(|| SessionError::refused(SessionErrorCode::NotFound, format!("Session not found: {id}")))?;
            db.execute("UPDATE sessions SET model_profile = ?1 WHERE id = ?2", params![profile, id])?;
            Ok(SessionInfo {
                model_profile: (!profile.is_empty()).then(|| profile.to_owned()),
                ..existing
            })
        })
    }

    /// Deletes a session and everything private to it, refusing to leave no sessions at all.
    pub fn delete_session(&self, id: &str) -> Result<(String, String), SessionError> {
        self.delete_session_with(id, |_| Ok(()))
    }

    /// Runs `prepare` once the delete is valid and before it commits; used to archive the chat.
    pub fn delete_session_with<F>(
        &self,
        id: &str,
        prepare: F,
    ) -> Result<(String, String), SessionError>
    where
        F: FnOnce(&Connection) -> Result<(), SessionError>,
    {
        self.ensure_sessions()?;
        self.with(|db| {
            let mut statement =
                db.prepare("SELECT id, is_default FROM sessions ORDER BY created_at, rowid")?;
            let rows = statement
                .query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)? == 1))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            let Some(target) = rows.iter().find(|(session, _)| session == id) else {
                return Err(SessionError::refused(
                    SessionErrorCode::NotFound,
                    format!("Session not found: {id}"),
                ));
            };
            if rows.len() <= 1 {
                return Err(SessionError::refused(
                    SessionErrorCode::LastSession,
                    "The installation must keep at least one session",
                ));
            }
            let was_default = target.1;
            prepare(db)?;
            let tx = db.unchecked_transaction()?;
            tx.execute("DELETE FROM review_progress WHERE session = ?1", [id])?;
            tx.execute("DELETE FROM review_pending WHERE session = ?1", [id])?;
            tx.execute("DELETE FROM turn_checkpoints WHERE session_id = ?1", [id])?;
            tx.execute("DELETE FROM sessions WHERE id = ?1", [id])?;
            for table in [
                "messages",
                "meta",
                "summaries",
                "notices",
                "pending_subagent_results",
            ] {
                tx.execute(&format!("DELETE FROM {table} WHERE agent = ?1"), [id])?;
            }
            if was_default && let Some((next, _)) = rows.iter().find(|(session, _)| session != id) {
                tx.execute("UPDATE sessions SET is_default = 1 WHERE id = ?1", [next])?;
            }
            let default_id: String = tx.query_row(
                "SELECT id FROM sessions WHERE is_default = 1 LIMIT 1",
                [],
                |row| row.get(0),
            )?;
            tx.commit()?;
            Ok((id.to_owned(), default_id))
        })
    }

    /// Records activity so the session list can be ordered by recent use.
    pub fn touch(&self, id: &str) -> Result<(), SessionError> {
        self.ensure_sessions()?;
        self.with(|db| {
            db.execute(
                "UPDATE sessions SET last_at = ?1 WHERE id = ?2",
                params![now_iso(), id],
            )?;
            Ok(())
        })
    }

    fn assert_unique_name(
        &self,
        db: &Connection,
        name: &str,
        except: Option<&str>,
    ) -> Result<(), SessionError> {
        let mut statement = db.prepare("SELECT id, name FROM sessions")?;
        let rows = statement
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        let wanted = name.to_lowercase();
        if rows
            .iter()
            .any(|(id, existing)| except != Some(id.as_str()) && existing.to_lowercase() == wanted)
        {
            return Err(SessionError::refused(
                SessionErrorCode::DuplicateName,
                format!("Session \"{name}\" already exists"),
            ));
        }
        Ok(())
    }
}

fn row_to_info(row: &rusqlite::Row<'_>) -> rusqlite::Result<SessionInfo> {
    let model_profile: String = row.get(5)?;
    Ok(info_of(
        row.get(0)?,
        row.get(1)?,
        row.get::<_, i64>(2)? == 1,
        row.get(3)?,
        row.get(4)?,
        (!model_profile.is_empty()).then_some(model_profile),
    ))
}
