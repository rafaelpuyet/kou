//! One-shot model calls used by background work.
use super::fallback::reasoning_effort;
use super::messages::{ChatMessage, ModelRequest, ToolDefinition};
use super::providers::ResolvedProvider;
use super::stream::{StreamError, StreamOutcome, Transport, stream_chat};

fn base_request(
    provider: &ResolvedProvider,
    messages: &[ChatMessage],
    system: Option<&str>,
    tools: Option<&[ToolDefinition]>,
    effort: Option<&str>,
) -> ModelRequest {
    let mut full = Vec::new();
    if let Some(system) = system {
        full.push(ChatMessage::system(system));
    }
    full.extend_from_slice(messages);
    let mut request = ModelRequest::new(provider.model_id.clone(), full);
    if let Some(tools) = tools.filter(|tools| !tools.is_empty()) {
        request.tools = Some(tools.to_vec());
        request.tool_choice = Some("none".to_owned());
    }
    request.reasoning_effort = effort.and_then(reasoning_effort).map(str::to_owned);
    request
}

/// One streamed model call without injected instructions.
pub async fn stream_once<T: Transport>(
    transport: &T,
    provider: &ResolvedProvider,
    messages: &[ChatMessage],
    system: Option<&str>,
    tools: Option<&[ToolDefinition]>,
    effort: Option<&str>,
) -> Result<StreamOutcome, StreamError> {
    let request = base_request(provider, messages, system, tools, effort);
    stream_chat(transport, provider, &request, |_| {}).await
}
