//! Durable record of the run in flight for one subagent session. A restart reads these rows
//! back and continues or delivers them; stale writers cannot overwrite a newer run.
use std::path::Path;

use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::pool::SubagentOutcome;
use super::sessions::{AgentSession, now_iso, random_uuid};
use crate::storage::{StorageError, with_db};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RunPhase {
    Working,
    Review,
    Delivering,
}

impl RunPhase {
    fn parse(value: &str) -> Option<Self> {
        match value {
            "working" => Some(RunPhase::Working),
            "review" => Some(RunPhase::Review),
            "delivering" => Some(RunPhase::Delivering),
            _ => None,
        }
    }
}

fn default_version() -> u8 {
    1
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentRun {
    #[serde(default = "default_version")]
    pub version: u8,
    pub run_id: String,
    pub session_id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub owner: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<String>,
    #[serde(default)]
    pub routine_owned: bool,
    #[serde(default)]
    pub goal_mode: bool,
    #[serde(default)]
    pub goal: String,
    #[serde(default)]
    pub task: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_prompt: Option<String>,
    pub phase: RunPhase,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<SubagentOutcome>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome_at: Option<String>,
    #[serde(default)]
    pub task_stored: bool,
}

impl SubagentRun {
    pub fn normal(
        session: &AgentSession,
        owner: &str,
        parent_session_id: &str,
        routine_owned: bool,
        goal: &str,
        context: &str,
    ) -> Self {
        let task = if context.is_empty() {
            goal.to_owned()
        } else {
            format!("Goal: {goal}\n\nContext:\n{context}")
        };
        SubagentRun {
            version: 1,
            run_id: random_uuid(),
            session_id: session.id.clone(),
            name: session.name.clone(),
            owner: owner.to_owned(),
            parent_session_id: Some(parent_session_id.to_owned()),
            routine_owned,
            goal_mode: false,
            goal: goal.to_owned(),
            task,
            next_prompt: None,
            phase: RunPhase::Working,
            outcome: None,
            outcome_at: None,
            task_stored: false,
        }
    }

    pub fn goal(
        session: &AgentSession,
        owner: &str,
        parent_session_id: &str,
        routine_owned: bool,
        goal: &str,
        first_task: &str,
    ) -> Self {
        SubagentRun {
            version: 1,
            run_id: random_uuid(),
            session_id: session.id.clone(),
            name: session.name.clone(),
            owner: owner.to_owned(),
            parent_session_id: Some(parent_session_id.to_owned()),
            routine_owned,
            goal_mode: true,
            goal: goal.to_owned(),
            task: first_task.to_owned(),
            next_prompt: Some(first_task.to_owned()),
            phase: RunPhase::Working,
            outcome: None,
            outcome_at: None,
            task_stored: false,
        }
    }
}

fn parse_run(raw: &str) -> Option<SubagentRun> {
    let value: Value = serde_json::from_str(raw).ok()?;
    if value.get("version")?.as_u64()? != 1 {
        return None;
    }
    if !value.get("runId")?.is_string() || !value.get("sessionId")?.is_string() {
        return None;
    }
    RunPhase::parse(value.get("phase")?.as_str()?)?;
    serde_json::from_value(value).ok()
}

pub fn save_subagent_run(data_dir: &Path, run: &SubagentRun) -> Result<(), StorageError> {
    let state = serde_json::to_string(run)?;
    with_db(data_dir, |db| {
        db.execute(
            "INSERT INTO subagent_runs(session_id, run_id, state, updated_at) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(session_id) DO UPDATE SET run_id = excluded.run_id, state = excluded.state,
             updated_at = excluded.updated_at WHERE subagent_runs.run_id = excluded.run_id",
            params![run.session_id, run.run_id, state, now_iso()],
        )?;
        Ok(())
    })
}

pub fn clear_subagent_run(
    data_dir: &Path,
    session_id: &str,
    run_id: Option<&str>,
) -> Result<(), StorageError> {
    with_db(data_dir, |db| {
        match run_id {
            Some(run_id) => {
                db.execute(
                    "DELETE FROM subagent_runs WHERE session_id = ?1 AND run_id = ?2",
                    params![session_id, run_id],
                )?;
            }
            None => {
                db.execute(
                    "DELETE FROM subagent_runs WHERE session_id = ?1",
                    [session_id],
                )?;
            }
        }
        Ok(())
    })
}

pub fn list_subagent_runs(data_dir: &Path) -> Result<Vec<SubagentRun>, StorageError> {
    with_db(data_dir, |db| {
        let mut statement = db.prepare("SELECT state FROM subagent_runs ORDER BY rowid")?;
        let rows = statement
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows.iter().filter_map(|raw| parse_run(raw)).collect())
    })
}
