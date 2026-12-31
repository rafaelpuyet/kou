//! Events delivered by the pending feed. `at` is milliseconds since the epoch, except a
//! reaction, which may arrive as an ISO string.
#[path = "push_more.rs"]
mod push_more;
pub use push_more::*;

use serde::{Deserialize, Serialize};

use crate::coerce;
use crate::common::{
    ApprovalReasonCode, Attachment, InitiatorKind, MessageButton, NoticeCode, PushOption,
    TextParams, TodoAttachment, TurnErrorAction, TurnErrorCode, TurnPhase, TurnState,
};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum PushEvent {
    #[serde(rename = "message")]
    Message(PushMessageEvent),
    #[serde(rename = "notice")]
    Notice(NoticeEvent),
    #[serde(rename = "call-request")]
    CallRequest(CallRequestEvent),
    #[serde(rename = "call-live")]
    CallLive(CallLiveEvent),
    #[serde(rename = "call-request-done")]
    CallRequestDone(CallRequestDoneEvent),
    #[serde(rename = "error")]
    Error(ErrorEvent),
    #[serde(rename = "retry")]
    Retry(RetryEvent),
    #[serde(rename = "user")]
    User(UserEvent),
    #[serde(rename = "reaction")]
    Reaction(ReactionEvent),
    #[serde(rename = "payment")]
    Payment(PaymentEvent),
    #[serde(rename = "progress")]
    Progress(ProgressEvent),
    #[serde(rename = "turn-status")]
    TurnStatus(TurnStatusEvent),
    #[serde(rename = "approval")]
    Approval(ApprovalEvent),
    #[serde(rename = "approval-design")]
    ApprovalDesign(ApprovalDesignEvent),
    #[serde(rename = "approval-done")]
    ApprovalDone(ApprovalDoneEvent),
    #[serde(rename = "question")]
    Question(QuestionEvent),
    #[serde(rename = "question-done")]
    QuestionDone(QuestionDoneEvent),
    #[serde(rename = "handoff")]
    Handoff(HandoffEvent),
    #[serde(rename = "handoff-done")]
    HandoffDone(HandoffDoneEvent),
    #[serde(rename = "view")]
    View(ViewEvent),
    #[serde(rename = "call")]
    Call(CallEvent),
    #[serde(rename = "subagents")]
    Subagents(SubagentsEvent),
    #[serde(rename = "sessions-changed")]
    SessionsChanged(SessionsChangedEvent),
    #[serde(rename = "read")]
    Read(ReadEvent),
}

impl PushEvent {
    pub fn id(&self) -> i64 {
        match self {
            PushEvent::Message(event) => event.id,
            PushEvent::Notice(event) => event.id,
            PushEvent::CallRequest(event) => event.id,
            PushEvent::CallLive(event) => event.id,
            PushEvent::CallRequestDone(event) => event.id,
            PushEvent::Error(event) => event.id,
            PushEvent::Retry(event) => event.id,
            PushEvent::User(event) => event.id,
            PushEvent::Reaction(event) => event.id,
            PushEvent::Payment(event) => event.id,
            PushEvent::Progress(event) => event.id,
            PushEvent::TurnStatus(event) => event.id,
            PushEvent::Approval(event) => event.id,
            PushEvent::ApprovalDesign(event) => event.id,
            PushEvent::ApprovalDone(event) => event.id,
            PushEvent::Question(event) => event.id,
            PushEvent::QuestionDone(event) => event.id,
            PushEvent::Handoff(event) => event.id,
            PushEvent::HandoffDone(event) => event.id,
            PushEvent::View(event) => event.id,
            PushEvent::Call(event) => event.id,
            PushEvent::Subagents(event) => event.id,
            PushEvent::SessionsChanged(event) => event.id,
            PushEvent::Read(event) => event.id,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushMessageEvent {
    pub id: i64,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub buttons: Option<Vec<MessageButton>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachment: Option<Attachment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<Attachment>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoticeEvent {
    pub id: i64,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<NoticeCode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<TextParams>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallRequestEvent {
    pub id: i64,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub call_id: String,
    pub reason: String,
    pub expires_at: i64,
    pub initiator: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub initiator_kind: Option<InitiatorKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub initiator_title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallLiveEvent {
    pub id: i64,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub call_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallRequestDoneEvent {
    pub id: i64,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub call_id: String,
    pub answered: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorEvent {
    pub id: i64,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub code: TurnErrorCode,
    pub message: String,
    pub retryable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_failure: Option<bool>,
    pub actions: Vec<TurnErrorAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_message_id: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetryEvent {
    pub id: i64,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub user_message_id: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_id: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserEvent {
    pub id: i64,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub todo: Option<TodoAttachment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachment: Option<Attachment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<Attachment>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upload_id: Option<String>,
}

/// A reaction keeps the timestamp it arrived with: the history copies it as an ISO string.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReactionEvent {
    pub id: i64,
    #[serde(deserialize_with = "coerce::number_or_string")]
    pub at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub message_id: i64,
    pub emoji: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProgressOutcome {
    TaskCreated,
    TaskClosed,
    RoutineCreated,
    RoutineEdited,
    RoutinePaused,
    RoutineResumed,
    RoutineDeleted,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressEvent {
    pub id: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<ProgressOutcome>,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    pub tool: String,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnStatusEvent {
    pub id: i64,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub turn_id: String,
    pub state: TurnState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phase: Option<TurnPhase>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalEvent {
    pub id: i64,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    pub request_id: String,
    pub text: String,
    pub options: Vec<PushOption>,
    pub expires_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub challenge: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requires_signature: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requires_vault_unlock: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason_code: Option<ApprovalReasonCode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason_params: Option<TextParams>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details_shortened: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recipients_shortened: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub designing: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vault: Option<Box<VaultUse>>,
}
