//! The contract between the harness and an official client that keeps its own agent loop.
//! The client asks for a tool and waits; the harness runs it with its own rules and answers.
use std::collections::BTreeMap;
use std::pin::Pin;

use futures_util::future::BoxFuture;
use futures_util::stream::BoxStream;
use kou_protocol::{PlanLimits, PlanWindow};
use serde_json::Number;

use crate::llm::messages::{ChatMessage, PromptTokenDetails, TokenUsage, ToolDefinition};
use crate::llm::stream::StreamError;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum NativeClientId {
    Claude,
    Chatgpt,
    Antigravity,
    Grok,
}

impl NativeClientId {
    pub const ALL: [NativeClientId; 4] = [
        NativeClientId::Claude,
        NativeClientId::Chatgpt,
        NativeClientId::Antigravity,
        NativeClientId::Grok,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            NativeClientId::Claude => "claude",
            NativeClientId::Chatgpt => "chatgpt",
            NativeClientId::Antigravity => "antigravity",
            NativeClientId::Grok => "grok",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            NativeClientId::Claude => "Claude",
            NativeClientId::Chatgpt => "ChatGPT",
            NativeClientId::Antigravity => "Antigravity",
            NativeClientId::Grok => "Grok",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        NativeClientId::ALL
            .into_iter()
            .find(|client| client.as_str() == value.trim())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FinishReason {
    Stop,
    ToolCalls,
    Length,
    ContentFilter,
    Other,
}

impl FinishReason {
    pub fn as_str(&self) -> &'static str {
        match self {
            FinishReason::Stop => "stop",
            FinishReason::ToolCalls => "tool_calls",
            FinishReason::Length => "length",
            FinishReason::ContentFilter => "content-filter",
            FinishReason::Other => "other",
        }
    }
}

/// Usage as the official clients report it, with cache reads and writes apart from fresh input.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NativeUsage {
    pub input_total: u64,
    pub input_no_cache: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub output_total: u64,
    pub output_text: Option<u64>,
    pub output_reasoning: Option<u64>,
}

impl NativeUsage {
    pub fn to_token_usage(&self) -> TokenUsage {
        let details = (self.cache_read > 0 || self.cache_write > 0).then_some(PromptTokenDetails {
            cached: self.cache_read,
            cache_write: self.cache_write,
        });
        TokenUsage {
            input: self.input_total,
            output: self.output_total,
            prompt_details: details,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum NativeEvent {
    Text(String),
    Reasoning(String),
    ToolCall {
        id: String,
        name: String,
        input: String,
    },
    /// Closes one model call. After `tool-calls` the client is waiting for `answer`.
    Finish {
        reason: FinishReason,
        usage: Option<NativeUsage>,
    },
}

#[derive(Debug, Clone)]
pub struct NativeRequest {
    pub model: String,
    pub system: String,
    /// Neutral history, without the system message.
    pub messages: Vec<ChatMessage>,
    pub tools: Vec<ToolDefinition>,
    pub reasoning: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum NativeToolOutput {
    Text(String),
    ErrorText(String),
    Json(serde_json::Value),
    ErrorJson(serde_json::Value),
    ExecutionDenied(Option<String>),
    Content(Vec<crate::llm::messages::ContentPart>),
}

impl NativeToolOutput {
    pub fn from_tool_output(output: &crate::llm::tool_output::ToolResultOutput) -> Self {
        use crate::llm::tool_output::ToolResultOutput as Output;
        match output {
            Output::Text { value } => NativeToolOutput::Text(value.clone()),
            Output::ErrorText { value } => NativeToolOutput::ErrorText(value.clone()),
            Output::Json { value } => NativeToolOutput::Json(value.clone()),
            Output::ErrorJson { value } => NativeToolOutput::ErrorJson(value.clone()),
            Output::ExecutionDenied { reason } => NativeToolOutput::ExecutionDenied(reason.clone()),
            Output::Content { value } => NativeToolOutput::Content(value.clone()),
        }
    }

    pub fn text(&self) -> &str {
        match self {
            NativeToolOutput::Text(value) | NativeToolOutput::ErrorText(value) => value,
            _ => "",
        }
    }

    pub fn is_failure(&self) -> bool {
        matches!(
            self,
            NativeToolOutput::ErrorText(_)
                | NativeToolOutput::ErrorJson(_)
                | NativeToolOutput::ExecutionDenied(_)
        )
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct NativeToolResult {
    pub id: String,
    pub output: NativeToolOutput,
}

/// One live run of the client.
pub trait NativeSession: Send + Sync {
    /// Events of the current model call, up to and including its `finish`.
    fn read(&self) -> BoxStream<'_, Result<NativeEvent, StreamError>>;
    /// Hands over every result of the last `tool-calls`; the client goes on to its next call.
    fn answer(&self, results: Vec<NativeToolResult>);
    /// Goes on with the same conversation in a later turn. False when it cannot.
    fn resume(&self, _messages: Vec<ChatMessage>, _results: Vec<NativeToolResult>) -> bool {
        false
    }
    fn can_resume(&self) -> bool {
        false
    }
    /// Stops the answer under way but keeps the conversation for `resume`.
    fn interrupt(&self) -> bool {
        false
    }
    /// Ends the client now and removes what it left on disk. Safe to repeat.
    fn close(&self);
}

#[derive(Debug, Clone, PartialEq)]
pub struct NativeModel {
    pub id: String,
    pub context: Option<u64>,
    pub images: Option<bool>,
    pub reasoning_levels: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NativeStatus {
    pub installed: bool,
    /// The person signed in with a plan in the official client.
    pub signed_in: bool,
    pub version: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct NativeLimits {
    pub plan: Option<String>,
    pub windows: Vec<PlanWindow>,
}

impl NativeLimits {
    pub fn into_protocol(self, id: &str) -> PlanLimits {
        PlanLimits {
            id: id.to_owned(),
            plan: self.plan,
            windows: Some(self.windows),
        }
    }
}

pub trait NativeClient: Send + Sync {
    fn id(&self) -> NativeClientId;
    fn label(&self) -> &str;
    fn start(&self, request: NativeRequest) -> std::sync::Arc<dyn NativeSession>;
    /// Asks the client itself: its credential files are never opened.
    fn status(&self) -> BoxFuture<'_, NativeStatus>;
    fn models(&self) -> BoxFuture<'_, Result<Vec<NativeModel>, StreamError>>;
    /// How much of the plan is spent. No model is called.
    fn limits(&self) -> BoxFuture<'_, Result<NativeLimits, StreamError>>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NativeFailure {
    Missing,
    SignedOut,
    Limit,
    NotAllowed,
    Overloaded,
    Failed,
}

impl NativeFailure {
    pub fn status(self) -> u16 {
        match self {
            NativeFailure::Missing => 424,
            NativeFailure::SignedOut => 401,
            NativeFailure::Limit => 402,
            NativeFailure::NotAllowed => 403,
            NativeFailure::Overloaded => 503,
            NativeFailure::Failed => 500,
        }
    }

    pub fn retryable(self) -> bool {
        matches!(self, NativeFailure::Overloaded | NativeFailure::Failed)
    }
}

/// The retry chain reads the status: only a passing failure is tried again before the backup.
pub fn native_error(
    _client: NativeClientId,
    failure: NativeFailure,
    message: impl Into<String>,
) -> StreamError {
    use kou_protocol::TurnErrorCode;
    let code = match failure {
        NativeFailure::Missing => TurnErrorCode::Model,
        NativeFailure::SignedOut => TurnErrorCode::Auth,
        NativeFailure::Limit => TurnErrorCode::RateLimit,
        NativeFailure::NotAllowed => TurnErrorCode::Auth,
        NativeFailure::Overloaded => TurnErrorCode::Server,
        NativeFailure::Failed => TurnErrorCode::Server,
    };
    StreamError {
        code,
        message: message.into(),
        retryable: failure.retryable(),
        status: Some(failure.status()),
    }
}

pub type NativeClientCatalog = BTreeMap<String, Vec<String>>;

pub fn boxed<'a, T: Send + 'a>(
    future: impl std::future::Future<Output = T> + Send + 'a,
) -> BoxFuture<'a, T> {
    Box::pin(future)
}

pub fn boxed_stream<'a, T: Send + 'a>(
    stream: impl futures_util::Stream<Item = T> + Send + 'a,
) -> BoxStream<'a, T> {
    Box::pin(stream)
}

pub fn shared_session(
    session: std::sync::Arc<dyn NativeSession>,
) -> Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    Box::pin(async move { drop(session) })
}

pub fn integer_number(value: f64) -> Number {
    if value.is_finite() && value.fract() == 0.0 && value >= 0.0 && value <= u64::MAX as f64 {
        Number::from(value as u64)
    } else if value.is_finite() {
        Number::from_f64(value).unwrap_or_else(|| Number::from(0))
    } else {
        Number::from(0)
    }
}

pub fn random_uuid() -> String {
    use rand::Rng;
    let mut bytes = [0u8; 16];
    rand::rng().fill(&mut bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}
