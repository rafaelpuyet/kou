//! What a chat reopens with: its messages, open approvals and questions, and the turn state.
use serde::{Deserialize, Serialize};

use crate::common::{
    ApprovalReasonCode, Attachment, CallEnding, CallItem, CallTurn, InitiatorKind, NoticeCode,
    PushOption, TextParams, TodoAttachment, TurnErrorAction, TurnErrorCode,
};
use crate::events::push::{
    ApprovalCard, ProgressOutcome, QuestionEvent, QuestionGroup, SubagentItem, TurnStatusEvent,
    VaultUse,
};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryApproval {
    pub request_id: String,
    pub text: String,
    pub options: Vec<PushOption>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    pub at: String,
    pub expires_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub challenge: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requires_signature: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requires_vault_unlock: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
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
    pub card: Option<ApprovalCard>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vault: Option<VaultUse>,
}

/// One row of the reopened chat. `id`, `text`, `at` and `callId` are common to every kind.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum HistoryMessage {
    #[serde(rename = "user")]
    User(UserHistoryMessage),
    #[serde(rename = "message")]
    Message(MessageHistoryMessage),
    #[serde(rename = "notice")]
    Notice(NoticeHistoryMessage),
    #[serde(rename = "error")]
    Error(ErrorHistoryMessage),
    #[serde(rename = "progress")]
    Progress(ProgressHistoryMessage),
    #[serde(rename = "call")]
    Call(CallHistoryMessage),
    #[serde(rename = "question")]
    Question(QuestionHistoryMessage),
    #[serde(rename = "handoff")]
    Handoff(HandoffHistoryMessage),
    #[serde(rename = "view")]
    View(ViewHistoryMessage),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserHistoryMessage {
    pub id: i64,
    pub text: String,
    pub at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upload_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachment: Option<Attachment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<Attachment>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub todo: Option<TodoAttachment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reaction: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageHistoryMessage {
    pub id: i64,
    pub text: String,
    pub at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachment: Option<Attachment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<Attachment>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reaction: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoticeHistoryMessage {
    pub id: i64,
    pub text: String,
    pub at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<NoticeCode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<TextParams>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorHistoryMessage {
    pub id: i64,
    pub text: String,
    pub at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    pub code: TurnErrorCode,
    pub retryable: bool,
    pub actions: Vec<TurnErrorAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_message_id: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressHistoryMessage {
    pub id: i64,
    pub text: String,
    pub at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<ProgressOutcome>,
    pub tool: String,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallHistoryMessage {
    pub id: i64,
    pub text: String,
    pub at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    pub duration_seconds: i64,
    pub turns: Vec<CallTurn>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ending: Option<CallEnding>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub items: Option<Vec<CallItem>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio: Option<HistoryAudio>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub initiator: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub initiator_kind: Option<InitiatorKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub initiator_title: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HistoryAudio {
    Ready,
    Incomplete,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionHistoryMessage {
    pub id: i64,
    pub text: String,
    pub at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    pub question: String,
    pub options: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub questions: Option<Vec<QuestionGroup>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    pub closed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "crate::true_flag::is_not_true",
        deserialize_with = "crate::true_flag::deserialize"
    )]
    pub expired: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HandoffHistoryStatus {
    Confirmed,
    Expired,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffHistoryMessage {
    pub id: i64,
    pub text: String,
    pub at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    pub handoff_id: String,
    pub message: String,
    pub expires_at: i64,
    pub closed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<HandoffHistoryStatus>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewHistoryMessage {
    pub id: i64,
    pub text: String,
    pub at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    pub view_id: String,
    pub title: String,
    pub code: String,
    pub format: ViewFormatName,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ViewFormatName {
    Html,
    Svg,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryQuery {
    #[serde(default, deserialize_with = "crate::coerce::number_or_string")]
    pub limit: Option<u64>,
    #[serde(default, deserialize_with = "crate::coerce::number_or_string")]
    pub before: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub epoch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentsSummary {
    pub active: i64,
    pub items: Vec<SubagentItem>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryResponse {
    pub messages: Vec<HistoryMessage>,
    pub approvals: Vec<HistoryApproval>,
    pub questions: Vec<QuestionEvent>,
    pub cursor: i64,
    pub epoch: String,
    pub before: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default)]
    pub turn: Option<TurnStatusEvent>,
    /// Call open in this session on any device; messages sent meanwhile wait for it to end.
    #[serde(default)]
    pub call: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagents: Option<SubagentsSummary>,
}
