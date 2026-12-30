//! Streaming chat completions over one HTTP request. The deltas are handed to the caller as they
//! arrive; tool calls are accumulated until the provider finishes them, because their arguments
//! come in pieces and only the last frame is complete.
use std::collections::BTreeMap;

use kou_protocol::TurnErrorCode;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::catalog::may_sign;
use super::chat_stream::ChatStream;
use super::credentials::{has_credential, resolve_credential};
use super::messages::{ModelRequest, TokenUsage, ToolCall};
use super::provider_fetch::{
    apply_credential_env_headers, opencode_fetch_with_given, responses_fetch,
};
use super::providers::{Dialect, ResolvedProvider};
use super::sse::SseBuffer;
pub use super::transport::{HttpTransport, Transport, TransportResponse, TransportStreamResponse};
use super::usage::UsageCount;

/// What the provider sends while the answer is being written.
#[derive(Debug, Clone, PartialEq)]
pub enum StreamEvent {
    /// A piece of the answer text.
    Text(String),
    /// A piece of the model's reasoning, kept apart from the answer.
    Reasoning(String),
    /// A tool call finished; its arguments are complete.
    ToolCall(ToolCall),
    /// The provider reported usage; it can arrive more than once.
    Usage(TokenUsage),
}

/// The end of one streamed turn.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct StreamOutcome {
    pub text: String,
    pub reasoning: String,
    pub tool_calls: Vec<ToolCall>,
    pub usage: TokenUsage,
    pub finish_reason: Option<String>,
    /// A tool request that adds nothing to an answer already counted and recorded.
    pub same_answer: bool,
}

/// A provider failure that carries the code the clients already show.
#[derive(Debug, Clone)]
pub struct StreamError {
    pub code: TurnErrorCode,
    pub message: String,
    pub retryable: bool,
    pub status: Option<u16>,
}

impl std::fmt::Display for StreamError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for StreamError {}

impl StreamError {
    pub fn retryable(code: TurnErrorCode, message: impl Into<String>) -> Self {
        StreamError {
            code,
            message: message.into(),
            retryable: true,
            status: None,
        }
    }

    pub fn fatal(code: TurnErrorCode, message: impl Into<String>) -> Self {
        StreamError {
            code,
            message: message.into(),
            retryable: false,
            status: None,
        }
    }

    /// Maps a status code to the reason the person sees, as the product already does.
    pub fn from_status(status: u16, body: &str) -> Self {
        let message =
            provider_message(body).unwrap_or_else(|| format!("the provider answered {status}"));
        let mut error = match status {
            408 | 409 | 425 => StreamError::retryable(TurnErrorCode::Timeout, message),
            401 | 403 => StreamError::fatal(TurnErrorCode::Auth, message),
            429 => StreamError::retryable(TurnErrorCode::RateLimit, message),
            500..=599 => StreamError::retryable(TurnErrorCode::Server, message),
            400..=499 => StreamError::fatal(TurnErrorCode::Model, message),
            _ => StreamError::retryable(TurnErrorCode::Unknown, message),
        };
        error.status = Some(status);
        error
    }

    /// Maps an in-stream provider error event to the same codes the HTTP path uses.
    pub fn from_provider_error(code: Option<&str>, message: &str) -> Self {
        let message = message.trim();
        let message = if message.is_empty() {
            "the provider reported an error".to_owned()
        } else {
            message.to_owned()
        };
        let haystack = format!("{} {}", code.unwrap_or(""), message).to_lowercase();
        if haystack.contains("timeout") || haystack.contains("timed out") {
            StreamError::retryable(TurnErrorCode::Timeout, message)
        } else if haystack.contains("rate_limit")
            || haystack.contains("rate limit")
            || haystack.contains("too many requests")
            || haystack.contains("quota")
            || haystack.contains("429")
        {
            StreamError::retryable(TurnErrorCode::RateLimit, message)
        } else if haystack.contains("auth")
            || haystack.contains("unauthorized")
            || haystack.contains("invalid_api_key")
            || haystack.contains("401")
            || haystack.contains("403")
        {
            StreamError::fatal(TurnErrorCode::Auth, message)
        } else if haystack.contains("invalid_request")
            || haystack.contains("model")
            || haystack.contains("context_length")
            || haystack.contains("400")
            || haystack.contains("404")
        {
            StreamError::fatal(TurnErrorCode::Model, message)
        } else if haystack.contains("server_error")
            || haystack.contains("internal")
            || haystack.contains("overloaded")
            || haystack.contains("unavailable")
            || haystack.contains("500")
            || haystack.contains("502")
            || haystack.contains("503")
        {
            StreamError::retryable(TurnErrorCode::Server, message)
        } else if haystack.contains("network") || haystack.contains("connection") {
            StreamError::retryable(TurnErrorCode::Network, message)
        } else {
            StreamError::retryable(TurnErrorCode::Unknown, message)
        }
    }
}

fn provider_message(body: &str) -> Option<String> {
    let value: Value = serde_json::from_str(body).ok()?;
    let message = value
        .get("error")
        .and_then(|error| error.get("message").or(Some(error)))
        .and_then(Value::as_str)
        .or_else(|| value.get("message").and_then(Value::as_str))?;
    Some(message.trim().to_owned()).filter(|message| !message.is_empty())
}

/// Streams one turn. `on_event` is called for each delta as it arrives.
/// One model request, counted in the ledger under the origin of the current run.
pub async fn stream_chat<T, F>(
    transport: &T,
    provider: &ResolvedProvider,
    request: &ModelRequest,
    on_event: F,
) -> Result<StreamOutcome, StreamError>
where
    T: Transport,
    F: FnMut(StreamEvent) + Send,
{
    let Some(data_dir) = transport.usage_dir() else {
        return stream_uncounted(transport, provider, request, on_event).await;
    };
    let mut count = UsageCount::new(data_dir, provider);
    let result = stream_uncounted(transport, provider, request, on_event).await;
    count.finish(&result);
    result
}

/// The same request for a caller that records its own use.
pub(crate) async fn stream_uncounted<T, F>(
    transport: &T,
    provider: &ResolvedProvider,
    request: &ModelRequest,
    mut on_event: F,
) -> Result<StreamOutcome, StreamError>
where
    T: Transport,
    F: FnMut(StreamEvent) + Send,
{
    if provider.dialect == Dialect::OfficialClient {
        return super::native::stream::stream_native(
            provider,
            request,
            &mut on_event as &mut (dyn FnMut(StreamEvent) + Send),
        )
        .await;
    }
    let body = match provider.dialect {
        Dialect::Responses => super::wire::responses_body(request),
        _ => super::wire::chat_completions_body(request, provider.kind),
    }
    .map_err(|error| StreamError::fatal(TurnErrorCode::Model, error))?;
    let url = provider.url();
    let mut api_key = provider.api_key.trim().to_owned();
    let mut credential_env = BTreeMap::new();
    if has_credential(&provider.name) {
        match resolve_credential(&provider.name) {
            Ok(Some(credential)) => {
                api_key = credential.api_key.trim().to_owned();
                if api_key.is_empty() {
                    return Err(StreamError::fatal(
                        TurnErrorCode::Auth,
                        format!("credential for provider '{}' is empty", provider.name),
                    ));
                }
                if !may_sign(&credential, &url, provider.endpoint_bound) {
                    return Err(StreamError::fatal(
                        TurnErrorCode::Auth,
                        format!(
                            "the credential for '{}' only signs its original endpoint",
                            provider.name
                        ),
                    ));
                }
                credential_env = credential.env;
            }
            Ok(None) if api_key.is_empty() => {
                return Err(StreamError::fatal(
                    TurnErrorCode::Auth,
                    format!(
                        "credential for provider '{}' is no longer available",
                        provider.name
                    ),
                ));
            }
            Ok(None) => {}
            Err(message) => {
                return Err(StreamError::fatal(TurnErrorCode::Auth, message));
            }
        }
    }
    let mut headers = BTreeMap::new();
    headers.insert("content-type".to_owned(), "application/json".to_owned());
    headers.insert("accept".to_owned(), "text/event-stream".to_owned());
    if !api_key.is_empty() {
        headers.insert("authorization".to_owned(), format!("Bearer {api_key}"));
    }
    if request.store == Some(false) {
        headers.insert("store".to_owned(), "false".to_owned());
    }
    for (name, value) in &provider.headers {
        if let Some(variable) = value.strip_prefix('$') {
            if let Some(value) = credential_env.get(variable) {
                headers.insert(name.clone(), value.clone());
            }
        } else {
            headers.insert(name.clone(), value.clone());
        }
    }
    if !credential_env.is_empty() {
        apply_credential_env_headers(&mut headers, &credential_env);
    }
    let prepared = match provider.dialect {
        Dialect::Responses => responses_fetch(headers, body),
        _ => opencode_fetch_with_given(
            &provider.base_url,
            &url,
            headers,
            body,
            None,
            Some(&provider.headers),
        )
        .map_err(|error| StreamError::fatal(TurnErrorCode::Model, error.to_string()))?,
    };

    let mut decoder = StreamDecoder::new(provider.dialect);
    let response = transport
        .post_stream(&url, prepared.headers, prepared.body, &mut |chunk| {
            decoder.push(chunk, &mut on_event);
        })
        .await;
    match response {
        Ok(response) => {
            if let Some(error) = decoder.take_error() {
                return Err(error);
            }
            if !(200..300).contains(&response.status) {
                return Err(StreamError::from_status(response.status, &response.body));
            }
            decoder.finish(&mut on_event)
        }
        Err(error) => {
            if let Some(error) = decoder.take_error() {
                return Err(error);
            }
            if error.starts_with("model call timeout") {
                Err(StreamError::retryable(TurnErrorCode::Timeout, error))
            } else {
                Err(StreamError::retryable(TurnErrorCode::Network, error))
            }
        }
    }
}

struct StreamDecoder {
    state: StreamState,
    sse: SseBuffer,
    error: Option<StreamError>,
}

enum StreamState {
    Chat(ChatStream),
    Responses(super::responses::ResponsesStream),
}

impl StreamDecoder {
    fn new(dialect: Dialect) -> Self {
        let state = match dialect {
            Dialect::ChatCompletions => StreamState::Chat(ChatStream::new()),
            Dialect::Responses => StreamState::Responses(super::responses::ResponsesStream::new()),
            Dialect::OfficialClient => StreamState::Chat(ChatStream::new()),
        };
        StreamDecoder {
            state,
            sse: SseBuffer::new(),
            error: None,
        }
    }

    fn push(&mut self, chunk: &str, on_event: &mut dyn FnMut(StreamEvent)) {
        let StreamDecoder { state, sse, error } = self;
        sse.push(chunk, &mut |payload, event| {
            deliver(state, error, payload, event, on_event)
        });
    }

    fn take_error(&mut self) -> Option<StreamError> {
        self.error.take()
    }

    fn finish(
        &mut self,
        on_event: &mut dyn FnMut(StreamEvent),
    ) -> Result<StreamOutcome, StreamError> {
        if let Some(error) = self.error.take() {
            return Err(error);
        }
        let StreamDecoder { state, sse, error } = self;
        sse.finish(&mut |payload, event| deliver(state, error, payload, event, on_event));
        if let Some(error) = error.take() {
            return Err(error);
        }
        match state {
            StreamState::Chat(chat) => Ok(chat.finish(on_event)),
            StreamState::Responses(responses) => responses.finish(on_event),
        }
    }
}

fn deliver(
    state: &mut StreamState,
    error: &mut Option<StreamError>,
    payload: &str,
    event: Option<&str>,
    on_event: &mut dyn FnMut(StreamEvent),
) {
    if error.is_some() {
        return;
    }
    let result = match state {
        StreamState::Chat(chat) => chat.push(payload, on_event),
        StreamState::Responses(responses) => responses.push(event, payload, on_event),
    };
    if let Err(stream_error) = result {
        *error = Some(stream_error);
    }
}

/// Reads the frames of one SSE body, yielding text, reasoning, complete tool calls and usage.
pub fn consume_stream(
    body: &str,
    on_event: &mut impl FnMut(StreamEvent),
) -> Result<StreamOutcome, StreamError> {
    let mut decoder = StreamDecoder::new(Dialect::ChatCompletions);
    decoder.push(body, on_event);
    decoder.finish(on_event)
}

/// Collects every frame of a body that arrived as one string, without re-reading it.
pub fn parse_stream_text(body: &str) -> String {
    consume_stream(body, &mut |_| {})
        .map(|outcome| outcome.text)
        .unwrap_or_default()
}

/// Keeps the derive honest for the response shape used by tests.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatCompletion {
    pub id: String,
    #[serde(default)]
    pub choices: Vec<Value>,
}
