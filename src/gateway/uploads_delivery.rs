//! Upload delivery receipts: content hash and the attachment of a prior matching upload.
use kou_protocol::{PushEvent, TodoAttachment};
use serde_json::json;
use sha2::{Digest, Sha256};

use super::event_store::EventStore;
use super::push::messages::restore_user_text;

pub(crate) fn upload_delivery_hash(
    session_id: &str,
    name: &str,
    mime: &str,
    caption: &str,
    reply_to: Option<i64>,
    todo: Option<&TodoAttachment>,
    bytes: &[u8],
) -> String {
    let payload = json!([session_id, name, mime, caption, reply_to, todo]);
    let mut hasher = Sha256::new();
    hasher.update(payload.to_string().as_bytes());
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

pub(crate) fn prior_upload_path(events: &EventStore, delivery_id: &str) -> Option<String> {
    let PushEvent::User(user) = events.user_upload(delivery_id).ok()?? else {
        return None;
    };
    user.attachment
        .as_ref()
        .map(|item| item.path.clone())
        .or_else(|| {
            user.attachments
                .as_ref()
                .and_then(|items| items.first())
                .map(|item| item.path.clone())
        })
        .or_else(|| restore_user_text(&user.text).1.map(|item| item.path))
}
