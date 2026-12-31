//! The `sessions` tool: list, create and rename the profile's chat sessions.
use std::path::{Path, PathBuf};
use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::{Value, json};

use kou_protocol::SessionInfo;

use crate::session::{SessionError, SessionStore};
use crate::storage::open_db;
use crate::tools::params::opt_string;
use crate::tools::registry::{Tool, ToolError, ToolOutput};
use crate::tools::run_scope::current_run_scope;

pub struct SessionsTool {
    data_dir: PathBuf,
    store: Option<Arc<SessionStore>>,
    on_changed: Option<Arc<dyn Fn() + Send + Sync>>,
}

impl SessionsTool {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        SessionsTool {
            data_dir: data_dir.into(),
            store: None,
            on_changed: None,
        }
    }

    pub fn with_store(store: Arc<SessionStore>, data_dir: impl Into<PathBuf>) -> Self {
        SessionsTool {
            data_dir: data_dir.into(),
            store: Some(store),
            on_changed: None,
        }
    }

    pub fn with_on_changed(mut self, on_changed: Arc<dyn Fn() + Send + Sync>) -> Self {
        self.on_changed = Some(on_changed);
        self
    }

    fn store(&self) -> Result<Arc<SessionStore>, ToolError> {
        if let Some(store) = &self.store {
            return Ok(store.clone());
        }
        let db = open_db(&self.data_dir).map_err(|error| ToolError::Failed(error.to_string()))?;
        Ok(Arc::new(SessionStore::open(db)))
    }

    fn notify_changed(&self) {
        if let Some(on_changed) = &self.on_changed {
            on_changed();
        }
    }

    fn execute(&self, args: &Value) -> Result<Value, ToolError> {
        let action = opt_string(args, "action")?.unwrap_or_else(|| "list".to_owned());
        let store = self.store()?;
        match action.as_str() {
            "list" => {
                let sessions = store
                    .list_sessions()
                    .map_err(|error| ToolError::Failed(session_error_message(&error)))?;
                let briefs: Vec<Value> = sessions.iter().map(brief).collect();
                Ok(json!({"sessions": briefs}))
            }
            "create" | "rename" => {
                if current_run_scope()
                    .and_then(|scope| scope.routine_name)
                    .is_some()
                {
                    return Ok(json!({
                        "ok": false,
                        "error": "A routine cannot create or rename sessions; only the person can ask for that in a chat."
                    }));
                }
                let name = opt_string(args, "name")?.unwrap_or_default();
                if name.trim().is_empty() {
                    return Ok(json!({
                        "ok": false,
                        "error": format!("{action} needs a session name")
                    }));
                }
                let id = opt_string(args, "id")?.unwrap_or_default();
                let id = id.trim();
                if action == "rename" && id.is_empty() {
                    return Ok(json!({
                        "ok": false,
                        "error": "rename needs the id of the session, from list"
                    }));
                }
                let result = if action == "create" {
                    store.create_session(&name)
                } else {
                    store.rename_session(id, &name)
                };
                match result {
                    Ok(session) => {
                        self.notify_changed();
                        Ok(json!({"ok": true, "session": brief(&session)}))
                    }
                    Err(error) => Ok(json!({
                        "ok": false,
                        "error": session_error_message(&error)
                    })),
                }
            }
            other => Err(ToolError::Failed(format!(
                "action must be list, create or rename (got {other})"
            ))),
        }
    }
}

fn brief(session: &SessionInfo) -> Value {
    json!({
        "id": session.id,
        "name": session.name,
        "default": session.is_default,
        "lastAt": session.last_at,
    })
}

pub(crate) fn session_error_message(error: &SessionError) -> String {
    match error {
        SessionError::Refused { message, .. } => message.clone(),
        other => other.to_string(),
    }
}

impl Tool for SessionsTool {
    fn name(&self) -> &str {
        "sessions"
    }

    fn description(&self) -> String {
        "Manages the profile's chat sessions. Actions: `list` (default) returns id, name, default and last activity; \
         `create` with `name` opens a new session; `rename` with `id` and `name` changes a session's name and keeps its id. \
         Sessions are independent chats with the same agent: same instructions, tools and shared memory; only the conversation \
         is each one's own. Create or rename a session only when the person explicitly asks for it; never do it on your own \
         initiative. Sessions cannot be deleted with this tool; the person deletes them in the app. Use the returned id to \
         bind a routine or notification to a session (the routine tool's `sessionId` parameter); omit it to use the current one."
            .to_owned()
    }

    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["list", "create", "rename"],
                    "description": "Action to perform (default: list)"
                },
                "name": {
                    "type": "string",
                    "description": "create/rename: session name, 1 to 60 characters and unique in the profile"
                },
                "id": {
                    "type": "string",
                    "description": "rename: id of the session to rename, from list"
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

/// Lists session briefs for handlers that need session names without the tool wrapper.
pub fn list_session_briefs(store: &SessionStore) -> Result<Vec<Value>, ToolError> {
    store
        .list_sessions()
        .map(|sessions| sessions.iter().map(brief).collect())
        .map_err(|error| ToolError::Failed(session_error_message(&error)))
}

pub fn data_dir_of(store: &SessionStore) -> Option<&Path> {
    store.data_dir()
}
