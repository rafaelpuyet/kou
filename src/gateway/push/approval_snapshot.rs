//! Approval argument snapshot: redaction, size limits, signature/vault flags and card drawing.
use std::sync::Arc;
use std::time::Duration;

use kou_protocol::{ApprovalDesignEvent, ApprovalEvent, PushEvent};
use serde_json::{Map, Value};

use super::approval_details::{SECRET_FIELD, approval_details, redact};
use super::approvals::{ApprovalAbout, ApprovalBrief, ApprovalRequest};
use crate::gateway::devices::now_ms;
use crate::gateway::event_store::EventStore;
use crate::gateway::router::GatewayState;

const PREVIEW_CHARS: usize = 180;
const DEFAULT_APPROVAL_TIMEOUT_MS: i64 = 300_000;

pub(crate) fn approval_timeout_ms() -> i64 {
    match std::env::var("KOU_APPROVAL_TIMEOUT_MS") {
        Ok(raw) if !raw.trim().is_empty() => raw
            .trim()
            .parse::<i64>()
            .ok()
            .filter(|value| *value >= 0)
            .unwrap_or(DEFAULT_APPROVAL_TIMEOUT_MS),
        _ => DEFAULT_APPROVAL_TIMEOUT_MS,
    }
}

pub(crate) fn random_hex(bytes: usize) -> String {
    use rand::Rng;
    let mut raw = vec![0u8; bytes];
    rand::rng().fill(raw.as_mut_slice());
    raw.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn json_string(value: &Value) -> String {
    serde_json::to_string(value).unwrap_or_default()
}

pub(crate) fn redact_safe(value: &Value, redacted: &mut bool) -> Value {
    match value {
        Value::String(text) => {
            let safe = redact(text);
            if safe != *text {
                *redacted = true;
            }
            Value::String(safe)
        }
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|item| redact_safe(item, redacted))
                .collect(),
        ),
        Value::Object(map) => {
            let mut out = Map::new();
            for (key, item) in map {
                let safe = if SECRET_FIELD.is_match(key) {
                    *redacted = true;
                    Value::String("[REDACTED]".to_owned())
                } else {
                    redact_safe(item, redacted)
                };
                out.insert(key.clone(), safe);
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

pub(crate) struct Snapshot {
    pub preview: String,
    pub details: Option<String>,
    pub details_shortened: Option<bool>,
    pub recipients_shortened: Option<bool>,
    pub args: Option<Value>,
    pub recovery: Option<Value>,
}

pub(crate) fn snapshot(req: &ApprovalRequest) -> Snapshot {
    let mut redacted = false;
    let args_safe = req
        .args
        .as_ref()
        .map(|value| redact_safe(value, &mut redacted));
    let recovery_safe = req
        .recovery
        .as_ref()
        .map(|value| redact_safe(value, &mut redacted));
    let shown_safe = req
        .shown
        .as_ref()
        .map(|value| redact_safe(value, &mut redacted));
    let persisted_args = if redacted {
        None
    } else {
        args_safe.clone().filter(|value| !value.is_null())
    };
    let recovery = if redacted { None } else { recovery_safe };
    let preview_value = shown_safe.as_ref().or(args_safe.as_ref());
    let shown_text = preview_value.map(json_string).unwrap_or_default();
    let preview = if shown_text.chars().count() > PREVIEW_CHARS {
        format!(
            "{}…",
            shown_text.chars().take(PREVIEW_CHARS).collect::<String>()
        )
    } else {
        shown_text
    };
    let shown = req.shown.as_ref().or(req.args.as_ref());
    let details = approval_details(shown);
    let cut_details = details.details.filter(|value| value != &preview);
    Snapshot {
        preview,
        details: cut_details,
        details_shortened: details.details_shortened.then_some(true),
        recipients_shortened: details.recipients_shortened.then_some(true),
        args: persisted_args,
        recovery,
    }
}

pub(crate) fn requires_signature(args: Option<&Value>) -> bool {
    args.and_then(Value::as_object)
        .and_then(|map| map.get("requiresDeviceSignature"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

pub(crate) fn requires_vault_unlock(state: &GatewayState, req: &ApprovalRequest) -> bool {
    if req.tool != "vault" {
        return false;
    }
    let is_fill = req
        .args
        .as_ref()
        .and_then(Value::as_object)
        .and_then(|map| map.get("action"))
        .and_then(Value::as_str)
        == Some("fill");
    is_fill
        && state
            .data_dir
            .as_deref()
            .is_some_and(crate::vault::fill_asks_pin)
}

fn shown_args(event: &ApprovalEvent) -> Option<Value> {
    if event.details_shortened == Some(true) {
        return None;
    }
    let text = event
        .details
        .clone()
        .or_else(|| event.preview.clone())
        .unwrap_or_default();
    serde_json::from_str::<Value>(&text).ok()
}

pub(crate) fn can_draw(runtime: &super::PushRuntime, event: &ApprovalEvent) -> bool {
    runtime.designer().is_some()
        && event.tool.as_deref() != Some("vault")
        && shown_args(event).is_some()
}

pub(crate) async fn draw_approval(
    runtime: Arc<super::PushRuntime>,
    events: Arc<EventStore>,
    request_id: String,
    event: ApprovalEvent,
    about: Option<ApprovalAbout>,
    tool: String,
) {
    let Some(designer) = runtime.designer() else {
        return;
    };
    let Some(args) = shown_args(&event) else {
        return;
    };
    let request = event
        .session_id
        .as_deref()
        .and_then(|session| events.last_user_text(session).ok().flatten());
    let brief = ApprovalBrief {
        tool,
        name: about.as_ref().map(|about| about.name.clone()),
        description: about.and_then(|about| about.description),
        args,
        request,
    };
    let card = tokio::time::timeout(Duration::from_millis(45_000), designer.approval(brief))
        .await
        .ok()
        .flatten();
    let mut approvals = runtime.approvals();
    let Some(entry) = approvals.get_mut(&request_id) else {
        return;
    };
    entry.designing = false;
    if card.is_some() {
        entry.card = card.clone();
    }
    let session_id = event.session_id.clone();
    drop(approvals);
    let _ = events.append_new(PushEvent::ApprovalDesign(ApprovalDesignEvent {
        id: 0,
        at: now_ms(),
        session_id,
        request_id,
        card,
    }));
}
