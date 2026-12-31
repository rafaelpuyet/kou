//! Durable checkpoints of a model run in flight.
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use rusqlite::{OptionalExtension, TransactionBehavior, params};
use serde_json::Value;

use super::transcript::is_deleted_chat;
use super::turn_checkpoint_state::{parse_state, serialize_state};
use super::types::{SessionError, now_iso};
use crate::storage::open_db;

pub use super::turn_checkpoint_state::{
    SavedCall, TurnCheckpoint, TurnDeliveryFlags, TurnOwner, TurnTodo,
};

pub trait TurnCheckpointStore {
    fn save(&self, state: &TurnCheckpoint) -> Result<(), SessionError>;
    fn clear(&self, session_id: &str, turn_id: Option<&str>) -> Result<(), SessionError>;
    fn list(&self, owner: TurnOwner) -> Result<Vec<TurnCheckpoint>, SessionError>;
}

#[derive(Debug, Clone)]
pub struct SqliteTurnCheckpointStore {
    data_dir: PathBuf,
}

impl SqliteTurnCheckpointStore {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        SqliteTurnCheckpointStore {
            data_dir: data_dir.into(),
        }
    }
}

pub fn create_turn_checkpoint_store(data_dir: impl Into<PathBuf>) -> SqliteTurnCheckpointStore {
    SqliteTurnCheckpointStore::new(data_dir)
}

impl TurnCheckpointStore for SqliteTurnCheckpointStore {
    fn save(&self, state: &TurnCheckpoint) -> Result<(), SessionError> {
        let mut media = HashMap::new();
        let serialized = serialize_state(state, &mut media)?;
        let mut db = open_db(&self.data_dir)?;
        if is_deleted_chat(&db, &state.session_id)? {
            return Ok(());
        }
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = tx.execute(
            "INSERT INTO turn_checkpoints(session_id, turn_id, owner, state, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(session_id) DO UPDATE SET
               turn_id = excluded.turn_id, owner = excluded.owner,
               state = excluded.state, updated_at = excluded.updated_at
             WHERE turn_checkpoints.turn_id = excluded.turn_id",
            params![
                state.session_id,
                state.turn_id,
                state.owner.as_str(),
                serialized,
                now_iso()
            ],
        )?;
        if changed != 0 {
            for (hash, data) in media {
                let exists: Option<i64> = tx
                    .query_row(
                        "SELECT 1 FROM turn_checkpoint_media WHERE session_id = ?1 AND hash = ?2",
                        params![state.session_id, hash],
                        |row| row.get(0),
                    )
                    .optional()?;
                if exists.is_none() {
                    tx.execute(
                        "INSERT INTO turn_checkpoint_media(session_id, hash, data) VALUES (?1, ?2, ?3)",
                        params![state.session_id, hash, data],
                    )?;
                }
            }
        }
        tx.commit()?;
        Ok(())
    }

    fn clear(&self, session_id: &str, turn_id: Option<&str>) -> Result<(), SessionError> {
        let db = open_db(&self.data_dir)?;
        match turn_id {
            None => {
                db.execute(
                    "DELETE FROM turn_checkpoints WHERE session_id = ?1",
                    [session_id],
                )?;
            }
            Some(turn_id) => {
                db.execute(
                    "DELETE FROM turn_checkpoints WHERE session_id = ?1 AND turn_id = ?2",
                    params![session_id, turn_id],
                )?;
            }
        }
        Ok(())
    }

    fn list(&self, owner: TurnOwner) -> Result<Vec<TurnCheckpoint>, SessionError> {
        let db = open_db(&self.data_dir)?;
        let mut statement = db.prepare(
            "SELECT session_id, state FROM turn_checkpoints WHERE owner = ?1 ORDER BY rowid",
        )?;
        let rows = statement
            .query_map([owner.as_str()], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows
            .into_iter()
            .filter_map(|(session_id, state)| parse_state(&db, &session_id, &state))
            .collect())
    }
}

pub fn active_turn_ids(data_dir: &Path) -> HashSet<String> {
    let Ok(db) = open_db(data_dir) else {
        return HashSet::new();
    };
    let Ok(mut statement) = db.prepare("SELECT turn_id FROM turn_checkpoints WHERE owner = 'chat'")
    else {
        return HashSet::new();
    };
    let Ok(rows) = statement.query_map([], |row| row.get::<_, String>(0)) else {
        return HashSet::new();
    };
    rows.flatten().collect()
}

pub fn clear_turn_checkpoint(
    data_dir: &Path,
    session_id: &str,
    turn_id: Option<&str>,
) -> Result<(), SessionError> {
    create_turn_checkpoint_store(data_dir).clear(session_id, turn_id)
}

pub fn load_subagent_checkpoint(data_dir: &Path, agent_id: &str) -> Option<TurnCheckpoint> {
    let db = open_db(data_dir).ok()?;
    let state: Option<String> = db
        .query_row(
            "SELECT state FROM turn_checkpoints WHERE session_id = ?1 AND owner = 'subagent'",
            [agent_id],
            |row| row.get(0),
        )
        .optional()
        .ok()?;
    parse_state(&db, agent_id, &state?)
}

pub struct TurnCheckpointController<S: TurnCheckpointStore> {
    store: S,
    state: TurnCheckpoint,
    armed: bool,
    stopped: bool,
    started: bool,
    in_call: Option<Box<dyn Fn() -> bool>>,
}

impl<S: TurnCheckpointStore> TurnCheckpointController<S> {
    pub fn new(store: S, state: TurnCheckpoint) -> Self {
        TurnCheckpointController {
            store,
            state,
            armed: true,
            stopped: false,
            started: false,
            in_call: None,
        }
    }

    pub fn turn_id(&self) -> &str {
        &self.state.turn_id
    }

    pub fn state(&self) -> &TurnCheckpoint {
        &self.state
    }

    pub fn mark_resumed(&mut self) {
        self.started = true;
    }

    pub fn start(&mut self) -> Result<(), SessionError> {
        if self.stopped {
            return Ok(());
        }
        self.started = true;
        self.save()
    }

    fn save(&mut self) -> Result<(), SessionError> {
        if self.stopped || !self.armed || !self.started {
            return Ok(());
        }
        let in_call = self.in_call.as_ref().map(|probe| probe());
        if let Some(in_call) = in_call {
            self.state.in_call = Some(in_call);
        }
        self.store.save(&self.state)
    }

    pub fn watch_call<F: Fn() -> bool + 'static>(&mut self, in_call: F) {
        self.in_call = Some(Box::new(in_call));
    }

    pub fn next(&mut self, text: String) -> Result<(), SessionError> {
        self.state.text = text;
        self.state.calls.clear();
        self.state.messages = None;
        self.state.delivery = None;
        self.state.message_id = None;
        self.state.reply_to = None;
        self.state.reply_content = None;
        self.state.todo = None;
        self.save()
    }

    pub fn model_call(&mut self, messages: Vec<Value>) -> Result<(), SessionError> {
        self.state.messages = Some(messages);
        self.state.calls.clear();
        self.save()
    }

    pub fn tool_start(
        &mut self,
        tool_call_id: impl Into<String>,
        tool_name: impl Into<String>,
        input: Value,
    ) -> Result<(), SessionError> {
        self.state.calls.push(SavedCall {
            id: tool_call_id.into(),
            name: tool_name.into(),
            input,
            result: None,
            error: None,
        });
        self.save()
    }

    pub fn tool_end(
        &mut self,
        tool_call_id: &str,
        kind: &str,
        output: Option<Value>,
        error: Option<String>,
    ) -> Result<(), SessionError> {
        let Some(call) = self
            .state
            .calls
            .iter_mut()
            .find(|call| call.id == tool_call_id)
        else {
            return Ok(());
        };
        if kind == "tool-error" {
            call.error = Some(error.unwrap_or_else(|| "undefined".to_owned()));
        } else {
            call.result = Some(output.unwrap_or(Value::Null));
        }
        self.save()
    }

    pub fn delivery(&mut self, flags: TurnDeliveryFlags) -> Result<(), SessionError> {
        self.state.delivery = Some(TurnDeliveryFlags {
            used: flags.used,
            silent: flags.silent,
            attempted: (flags.attempted == Some(true)).then_some(true),
        });
        self.save()
    }

    pub fn disarm(&mut self) -> Result<(), SessionError> {
        if self.stopped {
            return Ok(());
        }
        self.armed = false;
        self.store
            .clear(&self.state.session_id, Some(&self.state.turn_id))
    }

    pub fn arm(&mut self) -> Result<(), SessionError> {
        if self.stopped {
            return Ok(());
        }
        self.armed = true;
        if self.started {
            self.save()?;
        }
        Ok(())
    }

    pub fn stop(&mut self) -> Result<(), SessionError> {
        self.stopped = true;
        self.armed = false;
        self.store
            .clear(&self.state.session_id, Some(&self.state.turn_id))
    }

    pub fn keep_for_resume(&mut self) {
        self.stopped = true;
        self.armed = false;
    }

    pub fn clear(&mut self) -> Result<(), SessionError> {
        self.store
            .clear(&self.state.session_id, Some(&self.state.turn_id))
    }
}
