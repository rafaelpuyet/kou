//! Human-readable failure classification and notices for approvals.
use kou_protocol::{ApprovalEvent, NoticeCode, NoticeEvent, PushEvent, TextParams};

use super::approval_details::redact;
use super::approvals::APPROVAL_EXPIRED;
use crate::gateway::devices::now_ms;

pub fn approval_failure(message: &str) -> (String, Option<String>) {
    if message == APPROVAL_EXPIRED {
        return ("expired".to_owned(), None);
    }
    if message.contains("Saved tool arguments are invalid") {
        return ("invalid-arguments".to_owned(), None);
    }
    if message.contains("missing its tool call") {
        return ("missing-call".to_owned(), None);
    }
    if let Some(rest) = message.strip_prefix("Tool \"")
        && let Some(end) = rest.find("\" is no longer available")
    {
        return ("tool-unavailable".to_owned(), Some(rest[..end].to_owned()));
    }
    if message.contains("tool context changed") {
        return ("context-changed".to_owned(), None);
    }
    if message.contains("Approval recovery is unavailable") {
        return ("recovery-unavailable".to_owned(), None);
    }
    if message.contains("that approval no longer exists") {
        return ("not-found".to_owned(), None);
    }
    if message.contains("Unrecognized approval response") {
        return ("invalid-response".to_owned(), None);
    }
    if message.contains("invalid or missing device signature") {
        return ("signature-invalid".to_owned(), None);
    }
    if message.contains("denied by user") {
        return ("denied".to_owned(), None);
    }
    if message.contains("did not reach the approval gate") {
        return ("not-delivered".to_owned(), None);
    }
    ("unknown".to_owned(), None)
}

pub fn approval_notice(
    events: &crate::gateway::event_store::EventStore,
    event: &ApprovalEvent,
    detail: &str,
) {
    let detail = redact(detail);
    let (reason, tool) = approval_failure(detail.as_str());
    let mut params = TextParams::new();
    params.insert(
        "requestId".to_owned(),
        kou_protocol::TextParam::Text(event.request_id.clone()),
    );
    params.insert(
        "reason".to_owned(),
        kou_protocol::TextParam::Text(reason.clone()),
    );
    if let Some(tool) = tool {
        params.insert("tool".to_owned(), kou_protocol::TextParam::Text(tool));
    }
    let code = if reason == "expired" {
        NoticeCode::ApprovalExpired
    } else {
        NoticeCode::ApprovalFailed
    };
    let _ = events.append_new(PushEvent::Notice(NoticeEvent {
        id: 0,
        at: now_ms(),
        session_id: event.session_id.clone(),
        text: format!("Approval {}: {}", event.request_id, detail),
        code: Some(code),
        params: Some(params),
    }));
}
