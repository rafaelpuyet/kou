use std::path::PathBuf;
use std::sync::Arc;

use chrono::{SecondsFormat, Utc};
use futures_util::future::BoxFuture;
use serde_json::{Value, json};

use crate::tools::registry::{Tool, ToolError, ToolOutput};

pub struct TodoTool {
    pub(super) data_dir: PathBuf,
    pub(super) now: Arc<dyn Fn() -> String + Send + Sync>,
}

impl TodoTool {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        Self::with_clock(
            data_dir,
            Arc::new(|| Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)),
        )
    }

    pub fn with_clock(
        data_dir: impl Into<PathBuf>,
        now: Arc<dyn Fn() -> String + Send + Sync>,
    ) -> Self {
        TodoTool {
            data_dir: data_dir.into(),
            now,
        }
    }
}

impl Tool for TodoTool {
    fn name(&self) -> &str {
        "todo"
    }

    fn description(&self) -> String {
        "Manages the TODO list (add, list, get, update, delete, notify). \
         `content` is what has to be done; `context` is a dated log that only grows; `due` is the deadline; \
         `nextCheckAt` is an optional ISO time for a proactive check (empty clears it). \
         An item may point to a record with record: \"set/identifier\"; get returns that record. \
         There is no status or priority: an item exists while open, and deleting it closes it. \
         Deleting requires a resolution. Worker changes add a passive notice to the base session. \
         `get` with reserve: true holds an exclusive in-memory reservation for the current run until it ends; \
         competing reservations, updates, deletes and notify calls return busy, while plain reads and list stay available."
            .to_owned()
    }

    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["add", "list", "get", "update", "delete", "notify"],
                    "description": "Action to perform (default: list)"
                },
                "id": {"type": "string", "minLength": 1, "maxLength": 16, "description": "Item id (t-1, t-2, …)"},
                "reserve": {
                    "type": "boolean",
                    "description": "With get: reserve this item for the current run before acting on it."
                },
                "title": {"type": "string", "minLength": 1, "maxLength": 200},
                "content": {
                    "type": "string",
                    "maxLength": 4000,
                    "description": "What has to be done: source, next step and who can pick it up."
                },
                "context": {
                    "type": "string",
                    "maxLength": 2000,
                    "description": "A dated update appended to the item's context; never overwrites earlier lines."
                },
                "expectedUpdatedAt": {
                    "type": "string",
                    "description": "If supplied, update or delete only if the item still has this updatedAt value."
                },
                "due": {
                    "type": "string",
                    "maxLength": 30,
                    "description": "Due date or latest date to list: an exact ISO timestamp with timezone when the time matters, otherwise a date (YYYY-MM-DD preferred; DD-MM-YYYY also accepted)."
                },
                "nextCheckAt": {
                    "type": "string",
                    "maxLength": 80,
                    "description": "Optional ISO time for the next proactive check; empty string clears it and uses the fallback."
                },
                "record": {
                    "type": "string",
                    "maxLength": 320,
                    "description": "Optional record reference \"set/identifier\"; empty string removes it"
                },
                "resolution": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 2000,
                    "description": "Required when deleting: how the item was resolved, in a paragraph or less."
                }
            }
        })
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let output = self.execute(&args)?;
            Ok(ToolOutput::text(output.to_string()))
        })
    }
}
