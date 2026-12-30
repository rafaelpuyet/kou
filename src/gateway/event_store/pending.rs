//! Durable dispatch obligations and startup recovery of turns left open by a previous process.
use kou_protocol::PushEvent;
use rusqlite::{OptionalExtension, params};

use super::{EventStore, rows, set_event_id};
use crate::storage::StorageError;

impl EventStore {
    /// Appends an event allocating the next id from the store header.
    pub fn append_new(&self, event: PushEvent) -> Result<i64, StorageError> {
        self.append_event(event, false)
    }

    /// Appends an inbound message or retry and records its dispatch obligation for recovery.
    pub fn append_dispatch(&self, event: PushEvent) -> Result<i64, StorageError> {
        self.append_event(event, true)
    }

    fn append_event(&self, mut event: PushEvent, dispatch: bool) -> Result<i64, StorageError> {
        self.tag_call(&mut event);
        let db = self.db.lock().expect("event store");
        let tx = db.unchecked_transaction()?;
        let next: i64 = tx.query_row("SELECT next FROM metadata", [], |row| row.get(0))?;
        let id = next.max(1);
        event = set_event_id(event, id);
        rows::insert_event(&tx, &event)?;
        if dispatch {
            let target = match &event {
                PushEvent::User(_) => Some(id),
                PushEvent::Retry(retry) => Some(retry.user_message_id),
                _ => None,
            };
            if let Some(target) = target {
                tx.execute(
                    "INSERT OR REPLACE INTO pending(key, id) VALUES (?1, ?2)",
                    params![format!("dispatch:{target}"), target],
                )?;
            }
        }
        tx.execute("UPDATE metadata SET next = ?1", [id + 1])?;
        tx.commit()?;
        drop(db);
        self.call_sent(&mut event);
        Ok(id)
    }

    pub fn mark_dispatched(&self, event_id: i64) -> Result<(), StorageError> {
        let db = self.db.lock().expect("event store");
        db.execute(
            "DELETE FROM pending WHERE key = ?1",
            [format!("dispatch:{event_id}")],
        )?;
        Ok(())
    }

    pub fn pending_dispatch_events(&self) -> Result<Vec<PushEvent>, StorageError> {
        let db = self.db.lock().expect("event store");
        let mut statement = db.prepare(
            "SELECT e.body FROM pending p JOIN events e ON e.id = p.id
             WHERE p.key LIKE 'dispatch:%' ORDER BY e.id",
        )?;
        let rows = statement
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows
            .into_iter()
            .filter_map(|body| serde_json::from_str::<PushEvent>(&body).ok())
            .collect())
    }

    pub fn has_started_turn(&self, source_message: &str) -> Result<bool, StorageError> {
        let db = self.db.lock().expect("event store");
        let found: Option<i64> = db
            .query_row(
                "SELECT 1 FROM events WHERE kind = 'turn-status' AND ref = ?1
                 AND json_extract(body, '$.state') = 'started' LIMIT 1",
                [source_message],
                |row| row.get(0),
            )
            .optional()?;
        Ok(found.is_some())
    }

    /// Open turns of a previous process that no checkpoint will resume are closed on reboot.
    pub fn close_restarted_turns(
        &self,
        resumable: &std::collections::HashSet<String>,
    ) -> Result<(), StorageError> {
        let open: Vec<kou_protocol::TurnStatusEvent> = self
            .pending()?
            .into_iter()
            .filter_map(|event| match event {
                PushEvent::TurnStatus(status)
                    if matches!(status.state, kou_protocol::TurnState::Started)
                        && !resumable.contains(&status.turn_id) =>
                {
                    Some(status)
                }
                _ => None,
            })
            .collect();
        for status in open {
            self.append_new(PushEvent::TurnStatus(kou_protocol::TurnStatusEvent {
                id: 0,
                at: crate::gateway::devices::now_ms(),
                session_id: status.session_id,
                turn_id: status.turn_id,
                state: kou_protocol::TurnState::Failed,
                phase: None,
                detail: None,
                source_message: None,
                reason: Some("Turn interrupted by server restart".to_owned()),
            }))?;
        }
        Ok(())
    }

    /// Appends the synthesized user message of a question answer. The clarification id is kept
    /// only in the stored JSON so history skips it; clients tolerate the extra field.
    pub fn append_user_clarification(
        &self,
        event: PushEvent,
        clarification_id: i64,
    ) -> Result<i64, StorageError> {
        let db = self.db.lock().expect("event store");
        let tx = db.unchecked_transaction()?;
        let next: i64 = tx.query_row("SELECT next FROM metadata", [], |row| row.get(0))?;
        let id = next.max(1);
        let event = set_event_id(event, id);
        let mut value = serde_json::to_value(&event)?;
        if let Some(object) = value.as_object_mut() {
            object.insert(
                "clarificationId".to_owned(),
                serde_json::Value::Number(clarification_id.into()),
            );
        }
        let body = serde_json::to_string(&value)?;
        rows::insert_event_json(&tx, &event, &body)?;
        tx.execute(
            "INSERT OR REPLACE INTO pending(key, id) VALUES (?1, ?2)",
            params![format!("dispatch:{id}"), id],
        )?;
        tx.execute("UPDATE metadata SET next = ?1", [id + 1])?;
        tx.commit()?;
        Ok(id)
    }
}
