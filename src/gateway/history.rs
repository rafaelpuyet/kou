//! `GET /history`: the reopened chat page in protocol order, with pending approvals, questions
//! and the open turn, paginated backwards and scoped to one session.
use std::collections::HashMap;
use std::sync::Arc;

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::Response;
use kou_protocol::{
    CallAudio, CallHistoryMessage, ErrorHistoryMessage, HandoffHistoryMessage,
    HandoffHistoryStatus, HandoffStatus, HistoryApproval, HistoryAudio, HistoryMessage,
    HistoryResponse, MessageHistoryMessage, NoticeCode, NoticeHistoryMessage, PaymentResult,
    ProgressHistoryMessage, PushEvent, QuestionDoneEvent, QuestionHistoryMessage, SubagentsSummary,
    UserHistoryMessage, ViewFormat, ViewFormatName, ViewHistoryMessage,
};

use super::event_store::EventStore;
use super::events::millis_to_iso;
use super::history_subagents::active_subagents;
use super::http;
use super::router::{GatewayState, is_authorized, query_pairs};
use super::scope::{default_session_id, in_session, resolve_session};
use crate::storage::StorageError;

struct HistoryParams {
    limit: usize,
    before: Option<f64>,
    session_id: Option<String>,
}

pub async fn history(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let params = parse_query(&uri);
    let session_id = match resolve_session(&state, params.session_id.as_deref()) {
        Ok(id) => id,
        Err(response) => return response,
    };
    let Some(events) = state.events.clone() else {
        return http::error(StatusCode::SERVICE_UNAVAILABLE, "events unavailable");
    };
    let default_id = match default_session_id(&state) {
        Ok(id) => id,
        Err(response) => return response,
    };
    let subagents = active_subagents(&state, &session_id);
    match build(&events, &session_id, &default_id, &params, subagents) {
        Ok(response) => response,
        Err(_) => http::error(StatusCode::INTERNAL_SERVER_ERROR, "internal"),
    }
}

fn parse_query(uri: &Uri) -> HistoryParams {
    let mut params = HistoryParams {
        limit: 100,
        before: None,
        session_id: None,
    };
    for (key, value) in query_pairs(uri) {
        match key.as_str() {
            "limit" => params.limit = cap_limit(&value),
            "before" => {
                let trimmed = value.trim();
                if !trimmed.is_empty()
                    && let Ok(number) = trimmed.parse::<f64>()
                    && number.is_finite()
                {
                    params.before = Some(number);
                }
            }
            "sessionId" => params.session_id = Some(value),
            _ => {}
        }
    }
    params
}

fn cap_limit(raw: &str) -> usize {
    let parsed = if raw.trim().is_empty() {
        0.0
    } else {
        raw.trim().parse::<f64>().unwrap_or(f64::NAN)
    };
    let clamped = if parsed.is_finite() {
        parsed.clamp(1.0, 300.0)
    } else {
        100.0
    };
    clamped.trunc() as usize
}

fn related(
    events: &EventStore,
    kind: &str,
    key: &str,
    session_id: &str,
    default_id: &str,
) -> Option<PushEvent> {
    events
        .related_in_scope(kind, key, session_id, default_id)
        .ok()
        .flatten()
}

fn build(
    events: &EventStore,
    session_id: &str,
    default_id: &str,
    params: &HistoryParams,
    subagents: SubagentsSummary,
) -> Result<Response, StorageError> {
    let spoken = events.history(session_id, default_id, params.before, params.limit as i64)?;
    let mut reactions = HashMap::new();
    let mut payments: HashMap<i64, (PaymentResult, Option<String>)> = HashMap::new();
    let mut question_done: HashMap<i64, QuestionDoneEvent> = HashMap::new();
    let mut handoff_done: HashMap<String, HandoffStatus> = HashMap::new();
    for event in &spoken {
        match event {
            PushEvent::Notice(notice) if notice.code == Some(NoticeCode::VaultCard) => {
                if let Some(PushEvent::Payment(payment)) = related(
                    events,
                    "payment",
                    &notice.id.to_string(),
                    session_id,
                    default_id,
                ) {
                    payments.insert(notice.id, (payment.result, payment.reason));
                }
            }
            PushEvent::Message(message) => {
                if let Some(PushEvent::Reaction(reaction)) = related(
                    events,
                    "reaction",
                    &message.id.to_string(),
                    session_id,
                    default_id,
                ) {
                    reactions.insert(message.id, reaction.emoji);
                }
            }
            PushEvent::User(user) => {
                if let Some(PushEvent::Reaction(reaction)) = related(
                    events,
                    "reaction",
                    &user.id.to_string(),
                    session_id,
                    default_id,
                ) {
                    reactions.insert(user.id, reaction.emoji);
                }
            }
            PushEvent::Question(question) => {
                if let Some(PushEvent::QuestionDone(done)) = related(
                    events,
                    "question-done",
                    &question.id.to_string(),
                    session_id,
                    default_id,
                ) {
                    question_done.insert(question.id, done);
                }
            }
            PushEvent::Handoff(handoff) => {
                if let Some(PushEvent::HandoffDone(done)) = related(
                    events,
                    "handoff-done",
                    &handoff.handoff_id,
                    session_id,
                    default_id,
                ) {
                    handoff_done.insert(handoff.handoff_id.clone(), done.status);
                }
            }
            _ => {}
        }
    }
    let messages = spoken
        .iter()
        .filter_map(|event| {
            history_message(event, &reactions, &payments, &question_done, &handoff_done)
        })
        .collect::<Vec<_>>();

    let now = chrono::Utc::now().timestamp_millis();
    let pending = events.pending()?;
    let mut approvals = Vec::new();
    let mut questions = Vec::new();
    for event in &pending {
        if !in_session(event, session_id, default_id) {
            continue;
        }
        match event {
            PushEvent::Approval(approval) if approval.expires_at > now => {
                let (designing, card) =
                    match events.approval_design(&approval.request_id, session_id, default_id)? {
                        Some(design) => (None, design.card),
                        None => (approval.designing, None),
                    };
                approvals.push(HistoryApproval {
                    request_id: approval.request_id.clone(),
                    text: approval.text.clone(),
                    options: approval.options.clone(),
                    call_id: approval.call_id.clone(),
                    at: millis_to_iso(approval.at),
                    expires_at: millis_to_iso(approval.expires_at),
                    challenge: approval.challenge.clone(),
                    requires_signature: approval.requires_signature,
                    requires_vault_unlock: approval.requires_vault_unlock,
                    tool: approval.tool.clone(),
                    reason_code: approval.reason_code,
                    reason_params: approval.reason_params.clone(),
                    preview: approval.preview.clone(),
                    details: approval.details.clone(),
                    details_shortened: approval.details_shortened,
                    recipients_shortened: approval.recipients_shortened,
                    designing,
                    card,
                    vault: approval.vault.as_deref().cloned(),
                });
            }
            PushEvent::Question(question) => questions.push(question.clone()),
            _ => {}
        }
    }
    let turn = pending.iter().rev().find_map(|event| match event {
        PushEvent::TurnStatus(status) if in_session(event, session_id, default_id) => {
            Some(status.clone())
        }
        _ => None,
    });
    let (epoch, _) = events.metadata()?;
    let cursor = events.cursor()?;
    let before = spoken.first().map(PushEvent::id);
    let response = HistoryResponse {
        messages,
        approvals,
        questions,
        cursor,
        epoch,
        before,
        session_id: Some(session_id.to_owned()),
        turn,
        call: None,
        subagents: Some(subagents),
    };
    Ok(http::json(
        StatusCode::OK,
        super::push::messages::history_roles(response)?,
    ))
}

fn history_message(
    event: &PushEvent,
    reactions: &HashMap<i64, String>,
    payments: &HashMap<i64, (PaymentResult, Option<String>)>,
    question_done: &HashMap<i64, QuestionDoneEvent>,
    handoff_done: &HashMap<String, HandoffStatus>,
) -> Option<HistoryMessage> {
    Some(match event {
        PushEvent::User(user) => {
            let (text, attachment, attachments) = super::push::messages::restored_user_fields(
                &user.text,
                user.attachments.as_ref(),
                user.attachment.as_ref(),
            );
            HistoryMessage::User(UserHistoryMessage {
                id: user.id,
                text,
                at: millis_to_iso(user.at),
                call_id: None,
                upload_id: user.upload_id.clone(),
                attachment,
                attachments,
                reply_to: user.reply_to,
                todo: user.todo.clone(),
                reaction: reactions.get(&user.id).cloned(),
            })
        }
        PushEvent::Message(message) => HistoryMessage::Message(MessageHistoryMessage {
            id: message.id,
            text: message.text.clone(),
            at: millis_to_iso(message.at),
            call_id: message.call_id.clone(),
            attachment: message.attachment.clone(),
            attachments: message.attachments.clone(),
            reply_to: message.reply_to,
            reaction: reactions.get(&message.id).cloned(),
        }),
        PushEvent::Notice(notice) => HistoryMessage::Notice(NoticeHistoryMessage {
            id: notice.id,
            text: notice.text.clone(),
            at: millis_to_iso(notice.at),
            call_id: None,
            code: notice.code,
            params: notice.params.as_ref().map(|params| {
                super::push::vault_uses::merge_history_payment(params, payments.get(&notice.id))
            }),
        }),
        PushEvent::Error(error) => HistoryMessage::Error(ErrorHistoryMessage {
            id: error.id,
            text: error.message.clone(),
            at: millis_to_iso(error.at),
            call_id: None,
            code: error.code,
            retryable: error.retryable,
            actions: error.actions.clone(),
            user_message_id: error.user_message_id,
        }),
        PushEvent::Progress(progress) => HistoryMessage::Progress(ProgressHistoryMessage {
            id: progress.id,
            text: if progress.detail.is_empty() {
                progress.tool.clone()
            } else {
                format!("{}: {}", progress.tool, progress.detail)
            },
            at: millis_to_iso(progress.at),
            call_id: progress.call_id.clone(),
            outcome: progress.outcome,
            tool: progress.tool.clone(),
            detail: progress.detail.clone(),
        }),
        PushEvent::Call(call) => HistoryMessage::Call(CallHistoryMessage {
            id: call.id,
            text: String::new(),
            at: millis_to_iso(call.at),
            call_id: call.call_id.clone(),
            duration_seconds: call.duration_seconds,
            turns: call.turns.clone(),
            ending: call.ending,
            started_at: call.started_at,
            items: call.items.clone(),
            audio: call.audio.map(|audio| match audio {
                CallAudio::Ready => HistoryAudio::Ready,
                CallAudio::Incomplete => HistoryAudio::Incomplete,
            }),
            initiator: call.initiator.clone(),
            initiator_kind: call.initiator_kind,
            initiator_title: call.initiator_title.clone(),
        }),
        PushEvent::Question(question) => {
            let resolution = question_done.get(&question.id);
            HistoryMessage::Question(QuestionHistoryMessage {
                id: question.id,
                text: question.question.clone(),
                at: millis_to_iso(question.at),
                call_id: None,
                question: question.question.clone(),
                options: question.options.clone(),
                questions: question.questions.clone(),
                expires_at: question.expires_at,
                closed: resolution.is_some(),
                answer: resolution.and_then(|done| done.answer.clone()),
                expired: resolution.and_then(|done| done.expired),
            })
        }
        PushEvent::Handoff(handoff) => {
            let status = handoff_done
                .get(&handoff.handoff_id)
                .map(|status| match status {
                    HandoffStatus::Confirmed => HandoffHistoryStatus::Confirmed,
                    HandoffStatus::Expired => HandoffHistoryStatus::Expired,
                    HandoffStatus::Cancelled => HandoffHistoryStatus::Cancelled,
                });
            HistoryMessage::Handoff(HandoffHistoryMessage {
                id: handoff.id,
                text: handoff.message.clone(),
                at: millis_to_iso(handoff.at),
                call_id: handoff.call_id.clone(),
                handoff_id: handoff.handoff_id.clone(),
                message: handoff.message.clone(),
                expires_at: handoff.expires_at,
                closed: status.is_some(),
                status,
            })
        }
        PushEvent::View(view) => HistoryMessage::View(ViewHistoryMessage {
            id: view.id,
            text: view.title.clone(),
            at: millis_to_iso(view.at),
            call_id: view.call_id.clone(),
            view_id: view.view_id.clone(),
            title: view.title.clone(),
            code: view.code.clone(),
            format: match view.format {
                ViewFormat::Html => ViewFormatName::Html,
                ViewFormat::Svg => ViewFormatName::Svg,
            },
        }),
        _ => return None,
    })
}
