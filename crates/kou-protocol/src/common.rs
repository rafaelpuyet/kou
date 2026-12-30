//! Enums and small shapes shared by requests, responses and events.
use serde::{Deserialize, Serialize};

pub use crate::TextParams;

/// Error body returned by every gateway endpoint on failure.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ErrorResponse {
    pub error: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OkResponse {
    pub ok: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Attachment {
    pub path: String,
    pub mime: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
}

/// Task the owner attached to a message from their task list.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TodoAttachment {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MessageButton {
    pub text: String,
    pub callback_data: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ApprovalSide {
    Once,
    Always,
    No,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PushOption {
    pub id: ApprovalSide,
    pub text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TurnErrorCode {
    Timeout,
    Network,
    Auth,
    RateLimit,
    Model,
    FreeModel,
    Server,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TurnErrorAction {
    Retry,
    Model,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TurnPhase {
    Thinking,
    Retrying,
    Tool,
    Subagent,
    Approval,
    Delivering,
}

/// Stable keys for system notices; clients resolve them to localized copy.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub enum NoticeCode {
    #[serde(rename = "model.unavailable")]
    ModelUnavailable,
    #[serde(rename = "routine.retry")]
    RoutineRetry,
    #[serde(rename = "routine.exhausted")]
    RoutineExhausted,
    #[serde(rename = "approval.expired")]
    ApprovalExpired,
    #[serde(rename = "approval.failed")]
    ApprovalFailed,
    #[serde(rename = "call.started")]
    CallStarted,
    #[serde(rename = "vault.login")]
    VaultLogin,
    #[serde(rename = "vault.card")]
    VaultCard,
}

/// What the shop's page said about a payment. Until it is told, it is not confirmed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PaymentResult {
    Paid,
    Rejected,
}

impl PaymentResult {
    pub fn as_str(self) -> &'static str {
        match self {
            PaymentResult::Paid => "paid",
            PaymentResult::Rejected => "rejected",
        }
    }
}

/// Why an approval was requested; the client renders the localized sentence.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub enum ApprovalReasonCode {
    #[serde(rename = "tool.ask")]
    ToolAsk,
    #[serde(rename = "command.ask")]
    CommandAsk,
    #[serde(rename = "mcp.ask")]
    McpAsk,
    #[serde(rename = "mcp.ask-global")]
    McpAskGlobal,
    #[serde(rename = "vault.login")]
    VaultLogin,
    #[serde(rename = "vault.card")]
    VaultCard,
    #[serde(rename = "vault.ask")]
    VaultAsk,
    #[serde(rename = "generic")]
    Generic,
}

/// Built-in routine titles the clients translate instead of showing the server label.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RoutineTitleCode {
    Dreaming,
    JournalClose,
    MorningBriefing,
    UrgentNotice,
    TodoReview,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TurnState {
    Started,
    Running,
    Done,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TurnStatus {
    #[serde(rename = "turnId")]
    pub turn_id: String,
    #[serde(rename = "sessionId", default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub state: TurnState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phase: Option<TurnPhase>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(
        rename = "sourceMessage",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub source_message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CallRole {
    User,
    Assistant,
    Tool,
}

/// One thing said or done during a call.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum CallTurn {
    Said {
        role: SaidRole,
        text: String,
        at: i64,
    },
    Tool {
        role: ToolRole,
        text: String,
        tool: String,
        detail: String,
        at: i64,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SaidRole {
    User,
    Assistant,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ToolRole {
    Tool,
}

/// What was sent during a call; the event `id` holds it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CallItem {
    pub id: i64,
    pub kind: CallItemKind,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CallItemKind {
    Message,
    View,
    Approval,
    Handoff,
    Progress,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CallEnding {
    Hangup,
    Interrupted,
    Unanswered,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InitiatorKind {
    Routine,
    Notification,
    Agent,
    User,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CallOrigin {
    pub initiator: String,
    #[serde(
        rename = "initiatorKind",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub initiator_kind: Option<InitiatorKind>,
    #[serde(
        rename = "initiatorTitle",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub initiator_title: Option<String>,
}

/// A notice event carries localized copy parameters.
pub type NoticeParams = TextParams;
