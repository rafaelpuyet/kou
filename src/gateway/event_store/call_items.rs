//! What reaches a chat while it is in a call belongs to that call.
use kou_protocol::{CallItem, CallItemKind, PushEvent};

use super::{EventStore, event_session_id};
use crate::storage::StorageError;

const TITLE_CHARS: usize = 120;

/// How the store learns which call holds a chat, and tells the call what was sent.
pub struct CallLink {
    pub of: Box<dyn Fn(&str) -> Option<String> + Send + Sync>,
    pub sent: Box<dyn Fn(&PushEvent) + Send + Sync>,
}

fn call_slot(event: &mut PushEvent) -> Option<&mut Option<String>> {
    match event {
        PushEvent::Message(event) => Some(&mut event.call_id),
        PushEvent::View(event) => Some(&mut event.call_id),
        PushEvent::Approval(event) => Some(&mut event.call_id),
        PushEvent::Handoff(event) => Some(&mut event.call_id),
        PushEvent::Progress(event) => Some(&mut event.call_id),
        _ => None,
    }
}

fn item_of(event: PushEvent) -> Option<CallItem> {
    let (kind, id, at, title) = match event {
        PushEvent::Message(event) => {
            let name = event
                .attachments
                .as_ref()
                .and_then(|files| files.first())
                .or(event.attachment.as_ref())
                .map(|file| file.name.clone());
            let title = name.unwrap_or(event.text);
            (CallItemKind::Message, event.id, event.at, title)
        }
        PushEvent::View(event) => (CallItemKind::View, event.id, event.at, event.title),
        PushEvent::Approval(event) => (
            CallItemKind::Approval,
            event.id,
            event.at,
            event.tool.unwrap_or_default(),
        ),
        PushEvent::Handoff(event) => (CallItemKind::Handoff, event.id, event.at, event.message),
        PushEvent::Progress(event) => (CallItemKind::Progress, event.id, event.at, event.detail),
        _ => return None,
    };
    let title: String = title.trim().chars().take(TITLE_CHARS).collect();
    Some(CallItem {
        id,
        kind,
        at,
        title: (!title.is_empty()).then_some(title),
    })
}

impl EventStore {
    pub fn link_calls(&self, link: CallLink) {
        let _ = self.call.set(link);
    }

    pub(super) fn tag_call(&self, event: &mut PushEvent) {
        let session = event_session_id(event).map(str::to_owned);
        if let Some(slot) = call_slot(event)
            && let (Some(link), Some(session)) = (self.call.get(), session)
            && let Some(call) = (link.of)(&session)
        {
            *slot = Some(call);
        }
    }

    pub(super) fn call_sent(&self, event: &mut PushEvent) {
        if call_slot(event).is_some_and(|slot| slot.is_some())
            && let Some(link) = self.call.get()
        {
            (link.sent)(event);
        }
    }

    /// Everything sent to the chat during that call, in order.
    pub fn call_items(&self, call_id: &str) -> Result<Vec<CallItem>, StorageError> {
        let db = self.db.lock().expect("event store");
        let mut statement = db.prepare(
            "SELECT body FROM events WHERE ref = ?1
             AND kind IN ('message','view','approval','handoff','progress') ORDER BY id",
        )?;
        let rows = statement
            .query_map([call_id], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows
            .into_iter()
            .filter_map(|body| serde_json::from_str(&body).ok())
            .filter_map(item_of)
            .collect())
    }
}
