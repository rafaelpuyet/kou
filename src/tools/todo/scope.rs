//! Who changes a task and which chat it belongs to, from the run that calls the tool.
use std::path::Path;

use super::store::TodoItem;
use crate::session::{LEGACY_SESSION_ID, SessionStore, TranscriptMessage, TranscriptRole};
use crate::storage::open_db;
use crate::tools::current_run_scope;
use crate::tools::todo_followup::TODO_FOLLOWUP_MESSAGE_NAME;

const BASE: &str = "base";

pub(super) fn actor_name() -> String {
    let scope = current_run_scope().unwrap_or_default();
    match scope.routine_name.filter(|name| !name.trim().is_empty()) {
        Some(name) => name,
        None if scope.worker || scope.non_interactive => "worker".to_owned(),
        None => BASE.to_owned(),
    }
}

fn current_chat() -> Option<String> {
    current_run_scope()?
        .chat_session_id
        .map(|id| id.trim().to_owned())
        .filter(|id| !id.is_empty())
}

pub(super) fn default_session(data_dir: &Path) -> String {
    open_db(data_dir)
        .ok()
        .and_then(|db| SessionStore::open(db).default_session_id().ok())
        .unwrap_or_else(|| LEGACY_SESSION_ID.to_owned())
}

pub(super) fn bound_session(data_dir: &Path) -> String {
    current_chat().unwrap_or_else(|| default_session(data_dir))
}

/// The owner prefix of the isolated task review, which reports its own changes.
pub fn todo_review_owner(session_id: &str) -> String {
    format!("{TODO_FOLLOWUP_MESSAGE_NAME}:{session_id}")
}

fn isolated_review() -> bool {
    current_run_scope().is_some_and(|scope| {
        let owned = scope
            .routine_name
            .is_some_and(|name| name.starts_with(&todo_review_owner("")));
        owned
            && scope
                .session_id
                .is_some_and(|id| id.starts_with("todo-review-"))
    })
}

fn one_line(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Tells the chat what a background run did with a task; the chat's own changes need no notice.
pub(super) fn append_notice(data_dir: &Path, event: &str, item: &TodoItem, at: &str) -> bool {
    let actor = actor_name();
    if actor == BASE || isolated_review() {
        return false;
    }
    let row = TranscriptMessage {
        role: TranscriptRole::User,
        content: format!(
            "[todo {event}] {} · {} · {} · by: {}",
            item.id,
            one_line(&item.title),
            one_line(item.due.as_deref().unwrap_or("no due date")),
            one_line(&actor)
        ),
        name: Some("todo".to_owned()),
        at: Some(at.to_owned()),
        raw: None,
    };
    open_db(data_dir).is_ok_and(|db| {
        SessionStore::open(db)
            .append_messages(&bound_session(data_dir), &[row])
            .is_ok()
    })
}
