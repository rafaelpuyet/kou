//! `POST /answer` (approval or question bodies) and `POST /answer/audio` with baseline errors.
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use kou_protocol::ApprovalSide;
use serde_json::{Value, json};

use super::approvals::{APPROVAL_EXPIRED, ApprovalOutcome, finish};
use super::messages::session_of;
use super::questions::{open_question, settle_question, validate_answers};
use crate::gateway::devices::now_ms;
use crate::gateway::http;
use crate::gateway::router::{GatewayState, is_authorized};

enum AnswerBody {
    Approval {
        request_id: String,
        side: ApprovalSide,
        signature: Option<String>,
        credential_id: Option<String>,
        automatic: Option<bool>,
    },
    Answers {
        id: i64,
        answers: Vec<String>,
    },
    Cancel {
        id: i64,
    },
    Question {
        id: i64,
        answer: String,
    },
}

fn error_with_code(status: StatusCode, message: impl Into<String>, code: &str) -> Response {
    http::json(status, json!({ "error": message.into(), "code": code }))
}

fn schema_error() -> Response {
    error_with_code(StatusCode::BAD_REQUEST, "Invalid answer", "invalid_request")
}

fn is_safe_positive_int(value: &Value) -> Option<i64> {
    let number = value.as_i64()?;
    (number > 0).then_some(number)
}

fn exact_keys(
    object: &serde_json::Map<String, Value>,
    required: &[&str],
    optional: &[&str],
) -> bool {
    object
        .keys()
        .all(|key| required.contains(&key.as_str()) || optional.contains(&key.as_str()))
        && required.iter().all(|key| object.contains_key(*key))
}

fn parse_answer_body(value: &Value) -> Option<AnswerBody> {
    let object = value.as_object()?;
    if object.contains_key("requestId") {
        if !exact_keys(
            object,
            &["requestId", "side"],
            &["signature", "credentialId", "automatic"],
        ) {
            return None;
        }
        let request_id = object.get("requestId")?.as_str()?.to_owned();
        let side: ApprovalSide = serde_json::from_value(object.get("side")?.clone()).ok()?;
        let signature = match object.get("signature") {
            None => None,
            Some(Value::String(text)) => Some(text.clone()),
            Some(_) => return None,
        };
        let credential_id = match object.get("credentialId") {
            None => None,
            Some(Value::String(text)) => Some(text.clone()),
            Some(_) => return None,
        };
        let automatic = match object.get("automatic") {
            None => None,
            Some(Value::Bool(value)) => Some(*value),
            Some(_) => return None,
        };
        return Some(AnswerBody::Approval {
            request_id,
            side,
            signature,
            credential_id,
            automatic,
        });
    }
    if object.contains_key("answers") {
        if !exact_keys(object, &["id", "answers"], &[]) {
            return None;
        }
        let id = is_safe_positive_int(object.get("id")?)?;
        let list = object.get("answers")?.as_array()?;
        if list.is_empty() || list.len() > 5 {
            return None;
        }
        let mut answers = Vec::with_capacity(list.len());
        for item in list {
            let text = item.as_str()?.trim();
            if text.is_empty() {
                return None;
            }
            answers.push(text.to_owned());
        }
        return Some(AnswerBody::Answers { id, answers });
    }
    if object.contains_key("cancel") {
        if !exact_keys(object, &["id", "cancel"], &[]) {
            return None;
        }
        let id = is_safe_positive_int(object.get("id")?)?;
        if object.get("cancel")?.as_bool() != Some(true) {
            return None;
        }
        return Some(AnswerBody::Cancel { id });
    }
    if object.contains_key("answer") {
        if !exact_keys(object, &["id", "answer"], &[]) {
            return None;
        }
        let id = is_safe_positive_int(object.get("id")?)?;
        let answer = object.get("answer")?.as_str()?.to_owned();
        return Some(AnswerBody::Question { id, answer });
    }
    None
}

pub async fn answer(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    if body.len() > http::MAX_BODY {
        return http::error(StatusCode::PAYLOAD_TOO_LARGE, "the request is too large");
    }
    let value: Value = match std::str::from_utf8(&body)
        .ok()
        .and_then(|text| serde_json::from_str(text).ok())
    {
        Some(value) => value,
        None => return error_with_code(StatusCode::BAD_REQUEST, "Invalid JSON", "invalid_request"),
    };
    let parsed = match parse_answer_body(&value) {
        Some(parsed) => parsed,
        None => return schema_error(),
    };
    let Some(events) = state.events.clone() else {
        return http::error(StatusCode::SERVICE_UNAVAILABLE, "events unavailable");
    };
    let runtime = state.push_runtime();
    match parsed {
        AnswerBody::Approval {
            request_id,
            side,
            signature,
            credential_id,
            automatic,
        } => {
            let entry = runtime
                .approvals()
                .get(&request_id)
                .map(|entry| (entry.event.clone(), entry.vault.clone()));
            let Some((event, vault)) = entry else {
                return error_with_code(
                    StatusCode::NOT_FOUND,
                    "that approval no longer exists",
                    "approval_not_found",
                );
            };
            if !matches!(side, ApprovalSide::Once | ApprovalSide::No) {
                return error_with_code(
                    StatusCode::BAD_REQUEST,
                    "Unrecognized approval response",
                    "approval_invalid_answer",
                );
            }
            if event.expires_at <= now_ms() {
                finish(
                    &state,
                    &runtime,
                    &events,
                    &request_id,
                    ApprovalOutcome::Expired,
                    false,
                    Some(APPROVAL_EXPIRED.to_owned()),
                );
                return error_with_code(StatusCode::GONE, APPROVAL_EXPIRED, "approval_expired");
            }
            let deny = side == ApprovalSide::No;
            if event.requires_signature == Some(true) && !deny {
                let token = crate::gateway::auth::bearer(&headers);
                let verified = event.challenge.as_deref().is_some_and(|challenge| {
                    state
                        .devices
                        .verify_signature(&token, challenge, signature.as_deref())
                });
                if !verified {
                    return error_with_code(
                        StatusCode::FORBIDDEN,
                        "invalid or missing device signature",
                        "invalid_signature",
                    );
                }
            }
            let proposed = event
                .vault
                .as_ref()
                .and_then(|vault| vault.accounts.first())
                .map(|account| account.id.clone());
            let picked = credential_id.or_else(|| proposed.clone());
            // After a restart nobody holds the choice, and the request only stands for the
            // account it proposed.
            if side != ApprovalSide::No
                && let Some(picked) = picked
            {
                let accepted = match &vault {
                    Some(vault) => vault.choose(&picked, automatic.unwrap_or(false)),
                    None => Some(picked.as_str()) == proposed.as_deref(),
                };
                if !accepted {
                    return error_with_code(
                        StatusCode::CONFLICT,
                        "that account is no longer available for this request",
                        "credential_unavailable",
                    );
                }
            }
            if event.requires_vault_unlock == Some(true)
                && !deny
                && let Some(dir) = state.data_dir.as_deref()
                && let Err(error) = crate::vault::require_pin_since(dir, event.at.max(0) as u64)
            {
                return error_with_code(
                    StatusCode::from_u16(error.status())
                        .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                    error.to_string(),
                    error.code(),
                );
            }
            let outcome = if side == ApprovalSide::Once {
                ApprovalOutcome::Once
            } else {
                ApprovalOutcome::No
            };
            finish(&state, &runtime, &events, &request_id, outcome, false, None);
            http::json(StatusCode::OK, json!({ "ok": true }))
        }
        AnswerBody::Question { id, answer } => {
            let Some(event) = open_question(&events, id) else {
                return http::error(StatusCode::NOT_FOUND, "No pending question with that id");
            };
            let answers = match validate_answers(&event, &[answer]) {
                Ok(answers) => answers,
                Err(message) => return http::error(StatusCode::BAD_REQUEST, message),
            };
            if settle_question(&state, &runtime, &events, &event, Some(answers), false).is_err() {
                return http::error(StatusCode::INTERNAL_SERVER_ERROR, "internal");
            }
            http::json(StatusCode::OK, json!({ "ok": true }))
        }
        AnswerBody::Answers { id, answers } => {
            let Some(event) = open_question(&events, id) else {
                return http::error(StatusCode::NOT_FOUND, "No pending question with that id");
            };
            let answers = match validate_answers(&event, &answers) {
                Ok(answers) => answers,
                Err(message) => return http::error(StatusCode::BAD_REQUEST, message),
            };
            if settle_question(&state, &runtime, &events, &event, Some(answers), false).is_err() {
                return http::error(StatusCode::INTERNAL_SERVER_ERROR, "internal");
            }
            http::json(StatusCode::OK, json!({ "ok": true }))
        }
        AnswerBody::Cancel { id } => {
            let Some(event) = open_question(&events, id) else {
                return http::error(StatusCode::NOT_FOUND, "No pending question with that id");
            };
            if settle_question(&state, &runtime, &events, &event, None, false).is_err() {
                return http::error(StatusCode::INTERNAL_SERVER_ERROR, "internal");
            }
            http::json(StatusCode::OK, json!({ "ok": true }))
        }
    }
}

pub use super::answer_audio::answer_audio;

pub fn session_for(state: &GatewayState, id: Option<&str>) -> String {
    session_of(state, id)
}
