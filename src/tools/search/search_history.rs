//! The `search_history` tool: chat events, attachments and raw transcripts across sessions.
use std::path::PathBuf;
use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::{Value, json};

use kou_protocol::SessionInfo;

use crate::session::{ChatSearchInput, SessionStore, search_chat, search_transcript};
use crate::storage::open_db;
use crate::subagents::sessions as subagent_sessions;
use crate::tools::params::{opt_string, opt_u64};
use crate::tools::registry::{Tool, ToolError, ToolOutput};
use crate::tools::run_scope::current_run_scope;
use crate::tools::sessions::session_error_message;

pub struct SearchHistoryTool {
    data_dir: PathBuf,
    store: Option<Arc<SessionStore>>,
}

impl SearchHistoryTool {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        SearchHistoryTool {
            data_dir: data_dir.into(),
            store: None,
        }
    }

    pub fn with_store(data_dir: impl Into<PathBuf>, store: Arc<SessionStore>) -> Self {
        SearchHistoryTool {
            data_dir: data_dir.into(),
            store: Some(store),
        }
    }

    fn store(&self) -> Result<Arc<SessionStore>, ToolError> {
        if let Some(store) = &self.store {
            return Ok(store.clone());
        }
        let db = open_db(&self.data_dir).map_err(|error| ToolError::Failed(error.to_string()))?;
        Ok(Arc::new(SessionStore::open(db)))
    }

    fn execute(&self, args: &Value) -> Result<Value, ToolError> {
        let view = opt_string(args, "view")?.unwrap_or_else(|| "chat".to_owned());
        if view != "chat" && view != "transcript" {
            return Err(ToolError::Failed(
                "view must be \"chat\" or \"transcript\"".to_owned(),
            ));
        }
        let wanted = opt_string(args, "session")?
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty());
        let every = if wanted.as_deref() == Some("all") {
            Some(
                self.store()?
                    .list_sessions()
                    .map_err(|error| ToolError::Failed(session_error_message(&error)))?,
            )
        } else {
            None
        };
        let scope = current_run_scope();
        let scope_chat = scope
            .as_ref()
            .and_then(|scope| scope.chat_session_id.clone());
        let session_id = if every.is_some() || wanted.is_none() {
            match scope_chat {
                Some(id) => id,
                None => self
                    .store()?
                    .default_session_id()
                    .map_err(|error| ToolError::Failed(session_error_message(&error)))?,
            }
        } else {
            let wanted = wanted.clone().unwrap_or_default();
            self.store()?
                .resolve_session_id(Some(&wanted))
                .map_err(|error| ToolError::Failed(session_error_message(&error)))?
        };
        let id = match args.get("id") {
            None | Some(Value::Null) => None,
            Some(Value::Number(number)) => Some(
                number
                    .as_i64()
                    .filter(|value| *value > 0)
                    .ok_or_else(|| ToolError::Failed("id must be a positive integer".to_owned()))?,
            ),
            Some(_) => return Err(ToolError::Failed("id must be a number".to_owned())),
        };
        let keyword = opt_string(args, "keyword")?;
        let from = opt_string(args, "from")?;
        let to = opt_string(args, "to")?;
        let limit = match opt_u64(args, "limit")? {
            Some(limit) if (1..=100).contains(&limit) => limit as usize,
            Some(_) => return Err(ToolError::Failed("limit must be 1 to 100".to_owned())),
            None => 20,
        };
        if view == "transcript" {
            if id.is_some() {
                return Err(ToolError::Failed(
                    "id lookup is only available in chat view".to_owned(),
                ));
            }
            let Some(keyword) = keyword
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            else {
                return Err(ToolError::Failed(
                    "transcript search requires a keyword".to_owned(),
                ));
            };
            if from.is_some() || to.is_some() {
                return Err(ToolError::Failed(
                    "date filters are only available in chat view".to_owned(),
                ));
            }
            let scope_session = scope
                .as_ref()
                .and_then(|scope| scope.session_id.clone())
                .unwrap_or_default();
            let child =
                scope_session.starts_with("session-") || scope_session.starts_with("subagent-");
            let routine_name = scope.as_ref().and_then(|scope| scope.routine_name.clone());
            let agents: Vec<String> = match &every {
                Some(sessions) => sessions.iter().map(|session| session.id.clone()).collect(),
                None => {
                    let mut agents = vec![session_id.clone()];
                    if !child && wanted.is_none() {
                        let children = subagent_sessions::list_sessions(
                            &self.data_dir,
                            routine_name.as_deref().unwrap_or(""),
                        )
                        .map(|sessions| {
                            sessions
                                .into_iter()
                                .map(|session| format!("session-{}", session.id))
                                .collect::<Vec<_>>()
                        })
                        .unwrap_or_default();
                        agents.extend(children);
                    }
                    agents
                }
            };
            let matches = search_transcript(&self.data_dir, keyword, limit, Some(&agents))
                .map_err(|error| ToolError::Failed(session_error_message(&error)))?;
            let names: Option<Vec<(String, String)>> = every.as_ref().map(|sessions| {
                sessions
                    .iter()
                    .map(|session| (session.id.clone(), session.name.clone()))
                    .collect()
            });
            let matches: Vec<Value> = matches
                .into_iter()
                .map(|item| {
                    let mut value = serde_json::to_value(&item).unwrap_or_else(|_| json!({}));
                    if let (Some(names), Some(object)) = (&names, value.as_object_mut()) {
                        let name = names
                            .iter()
                            .find(|(id, _)| id == &item.session)
                            .map(|(_, name)| name.clone());
                        object.insert("sessionName".to_owned(), json!(name));
                    }
                    value
                })
                .collect();
            return Ok(json!({"view": "transcript", "matches": matches}));
        }
        let base_input = ChatSearchInput {
            id,
            keyword: keyword.clone(),
            from: from.clone(),
            to: to.clone(),
            limit: Some(limit),
            session_id: None,
        };
        if let Some(sessions) = every {
            let mut found: Vec<Value> = Vec::new();
            for session in sessions {
                let input = ChatSearchInput {
                    session_id: Some(session.id.clone()),
                    ..base_input.clone()
                };
                let rows = search_chat(&self.data_dir, &input)
                    .map_err(|error| ToolError::Failed(session_error_message(&error)))?;
                for mut row in rows {
                    if let Some(object) = row.as_object_mut() {
                        object.insert("session".to_owned(), json!(session.id));
                        object.insert("sessionName".to_owned(), json!(session.name));
                    }
                    found.push(row);
                }
            }
            found.sort_by(|left, right| {
                let left_at = left.get("at").and_then(Value::as_str).unwrap_or("");
                let right_at = right.get("at").and_then(Value::as_str).unwrap_or("");
                let left_id = left.get("id").and_then(Value::as_i64).unwrap_or(0);
                let right_id = right.get("id").and_then(Value::as_i64).unwrap_or(0);
                left_at.cmp(right_at).then(left_id.cmp(&right_id))
            });
            if found.len() > limit {
                found = found.split_off(found.len() - limit);
            }
            return Ok(json!({"view": "chat", "messages": found}));
        }
        let input = ChatSearchInput {
            session_id: Some(session_id),
            ..base_input
        };
        let rows = search_chat(&self.data_dir, &input)
            .map_err(|error| ToolError::Failed(session_error_message(&error)))?;
        Ok(json!({"view": "chat", "messages": rows}))
    }
}

impl Tool for SearchHistoryTool {
    fn name(&self) -> &str {
        "search_history"
    }

    fn description(&self) -> String {
        "Searches the visible chat or the raw transcript of this session, or of the person's other chat sessions with `session`. Chat results include messages, attachments, calls, reactions, questions, views and errors, and accept `id` to read one event exactly; transcript search requires a keyword."
            .to_owned()
    }

    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "view": {
                    "type": "string",
                    "enum": ["chat", "transcript"],
                    "default": "chat"
                },
                "session": {
                    "type": "string",
                    "description": "Session id from the `sessions` list, or `all` to search every chat session; omit it for the current one. With `all`, each result names its session"
                },
                "id": {
                    "type": "integer",
                    "exclusiveMinimum": 0,
                    "maximum": 9007199254740991i64,
                    "description": "Chat view only: return the chat event with this id"
                },
                "keyword": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 200
                },
                "from": {
                    "type": "string",
                    "description": "Inclusive ISO 8601 start timestamp, chat view only"
                },
                "to": {
                    "type": "string",
                    "description": "Inclusive ISO 8601 end timestamp, chat view only"
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 100,
                    "default": 20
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

/// Helper for callers that already hold a session list.
pub fn session_names(sessions: &[SessionInfo]) -> Vec<(String, String)> {
    sessions
        .iter()
        .map(|session| (session.id.clone(), session.name.clone()))
        .collect()
}
