//! Streamable HTTP transport (MCP 2025-06-18): JSON-RPC messages over POST, responses as
//! JSON or SSE, session id and protocol version headers, and session termination on close.
use std::collections::VecDeque;
use std::pin::Pin;
use std::time::Duration;

use bytes::Bytes;
use futures_util::future::BoxFuture;
use futures_util::{Stream, StreamExt};
use reqwest::header::{ACCEPT, CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue};
use serde_json::Value;

use super::client::McpError;
use super::config::McpServerConfig;
use super::transport::Transport;

const DEFAULT_PROTOCOL_VERSION: &str = "2025-06-18";
const SESSION_HEADER: &str = "mcp-session-id";
const PROTOCOL_HEADER: &str = "mcp-protocol-version";

type ResponseStream = Pin<Box<dyn Stream<Item = reqwest::Result<Bytes>> + Send>>;

#[derive(Default)]
struct SseParser {
    buffer: Vec<u8>,
    data: String,
}

impl SseParser {
    fn push(&mut self, chunk: &[u8], out: &mut VecDeque<Value>) -> Result<(), McpError> {
        self.buffer.extend_from_slice(chunk);
        while let Some(index) = self.buffer.iter().position(|byte| *byte == b'\n') {
            let mut line: Vec<u8> = self.buffer.drain(..=index).collect();
            line.pop();
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            self.line(&line, out)?;
        }
        Ok(())
    }

    fn finish(&mut self, out: &mut VecDeque<Value>) -> Result<(), McpError> {
        if !self.buffer.is_empty() {
            let mut line = std::mem::take(&mut self.buffer);
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            self.line(&line, out)?;
        }
        self.dispatch(out)
    }

    fn line(&mut self, bytes: &[u8], out: &mut VecDeque<Value>) -> Result<(), McpError> {
        let line = String::from_utf8_lossy(bytes);
        if line.is_empty() {
            return self.dispatch(out);
        }
        if line.starts_with(':') {
            return Ok(());
        }
        let (field, rest) = match line.split_once(':') {
            Some((field, rest)) => (field, rest.strip_prefix(' ').unwrap_or(rest)),
            None => (line.as_ref(), ""),
        };
        if field == "data" {
            if !self.data.is_empty() {
                self.data.push('\n');
            }
            self.data.push_str(rest);
        }
        Ok(())
    }

    fn dispatch(&mut self, out: &mut VecDeque<Value>) -> Result<(), McpError> {
        let data = std::mem::take(&mut self.data);
        if data.is_empty() {
            return Ok(());
        }
        let value: Value = serde_json::from_str(&data).map_err(|error| {
            McpError::Protocol(format!("invalid JSON in MCP SSE event: {error}"))
        })?;
        match value {
            Value::Array(items) => out.extend(items),
            other => out.push_back(other),
        }
        Ok(())
    }
}

pub struct HttpTransport {
    client: reqwest::Client,
    url: String,
    headers: HeaderMap,
    session_id: Option<String>,
    protocol_version: Option<String>,
    initialize_id: Option<Value>,
    pending: VecDeque<Value>,
    stream: Option<ResponseStream>,
    sse: SseParser,
}

impl HttpTransport {
    pub fn new(config: &McpServerConfig, timeout: Duration) -> Result<Self, McpError> {
        let url = config
            .url
            .as_deref()
            .map(str::trim)
            .filter(|url| !url.is_empty())
            .ok_or_else(|| {
                McpError::Failed(format!(
                    "MCP server \"{}\": HTTP server has no URL",
                    config.name
                ))
            })?
            .to_owned();
        let mut headers = HeaderMap::new();
        if let Some(configured) = &config.headers {
            for (name, value) in configured {
                let name = HeaderName::from_bytes(name.as_bytes()).map_err(|_| {
                    McpError::Failed(format!(
                        "MCP server \"{}\": invalid header name",
                        config.name
                    ))
                })?;
                let value = HeaderValue::from_str(value).map_err(|_| {
                    McpError::Failed(format!(
                        "MCP server \"{}\": invalid header value",
                        config.name
                    ))
                })?;
                headers.insert(name, value);
            }
        }
        let client = reqwest::Client::builder()
            .timeout(timeout)
            .build()
            .map_err(|error| McpError::Failed(format!("HTTP client error: {error}")))?;
        Ok(HttpTransport {
            client,
            url,
            headers,
            session_id: None,
            protocol_version: None,
            initialize_id: None,
            pending: VecDeque::new(),
            stream: None,
            sse: SseParser::default(),
        })
    }

    fn with_headers(&self, mut builder: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        for (name, value) in &self.headers {
            builder = builder.header(name.clone(), value.clone());
        }
        if let Some(session) = &self.session_id {
            builder = builder.header(HeaderName::from_static(SESSION_HEADER), session.clone());
        }
        if let Some(version) = &self.protocol_version {
            builder = builder.header(HeaderName::from_static(PROTOCOL_HEADER), version.clone());
        }
        builder
    }

    fn enqueue(&mut self, value: Value) {
        if let Value::Array(items) = value {
            for item in items {
                self.enqueue(item);
            }
            return;
        }
        let is_initialize = self
            .initialize_id
            .as_ref()
            .is_some_and(|id| value.get("id") == Some(id));
        if is_initialize {
            let negotiated = value
                .pointer("/result/protocolVersion")
                .and_then(Value::as_str)
                .filter(|version| !version.is_empty())
                .unwrap_or(DEFAULT_PROTOCOL_VERSION);
            self.protocol_version = Some(negotiated.to_owned());
            self.initialize_id = None;
        }
        self.pending.push_back(value);
    }
}

impl Transport for HttpTransport {
    fn send<'a>(&'a mut self, message: Value) -> BoxFuture<'a, Result<(), McpError>> {
        Box::pin(async move {
            self.stream = None;
            self.sse = SseParser::default();
            let is_initialize = message.get("method").and_then(Value::as_str) == Some("initialize");
            if is_initialize {
                self.initialize_id = message.get("id").cloned();
            }
            let body = serde_json::to_string(&message)
                .map_err(|error| McpError::Protocol(error.to_string()))?;
            let builder = self
                .client
                .post(&self.url)
                .header(CONTENT_TYPE, "application/json")
                .header(ACCEPT, "application/json, text/event-stream")
                .body(body);
            let response = self.with_headers(builder).send().await.map_err(|error| {
                McpError::Transport(format!("MCP HTTP request failed: {error}"))
            })?;
            let status = response.status();
            if is_initialize
                && let Some(session) = response.headers().get(SESSION_HEADER)
                && let Ok(session) = session.to_str()
                && !session.is_empty()
            {
                self.session_id = Some(session.to_owned());
            }
            if status == reqwest::StatusCode::NOT_FOUND && self.session_id.is_some() {
                return Err(McpError::SessionLost);
            }
            if status.as_u16() >= 500 {
                return Err(McpError::Transport(format!(
                    "MCP HTTP server answered {status}"
                )));
            }
            if status == reqwest::StatusCode::ACCEPTED || status == reqwest::StatusCode::NO_CONTENT
            {
                return Ok(());
            }
            if status == reqwest::StatusCode::OK {
                let content_type = response
                    .headers()
                    .get(CONTENT_TYPE)
                    .and_then(|value| value.to_str().ok())
                    .unwrap_or("")
                    .to_ascii_lowercase();
                if content_type.starts_with("text/event-stream") {
                    self.stream = Some(Box::pin(response.bytes_stream()));
                } else {
                    let bytes = response.bytes().await.map_err(|error| {
                        McpError::Transport(format!("MCP HTTP body failed: {error}"))
                    })?;
                    if !bytes.is_empty() {
                        let value: Value = serde_json::from_slice(&bytes).map_err(|error| {
                            McpError::Protocol(format!("invalid JSON from MCP server: {error}"))
                        })?;
                        self.enqueue(value);
                    }
                }
                return Ok(());
            }
            if status.is_success() {
                return Ok(());
            }
            Err(McpError::Failed(format!(
                "MCP HTTP server answered {status}"
            )))
        })
    }

    fn recv<'a>(&'a mut self) -> BoxFuture<'a, Result<Value, McpError>> {
        Box::pin(async move {
            if let Some(message) = self.pending.pop_front() {
                return Ok(message);
            }
            if let Some(mut stream) = self.stream.take() {
                loop {
                    match stream.next().await {
                        Some(Ok(chunk)) => {
                            let mut events = VecDeque::new();
                            let parsed = self.sse.push(&chunk, &mut events);
                            for event in events {
                                self.enqueue(event);
                            }
                            parsed?;
                            if let Some(message) = self.pending.pop_front() {
                                self.stream = Some(stream);
                                return Ok(message);
                            }
                        }
                        Some(Err(error)) => {
                            return Err(McpError::Transport(format!(
                                "MCP HTTP stream failed: {error}"
                            )));
                        }
                        None => {
                            let mut events = VecDeque::new();
                            let parsed = self.sse.finish(&mut events);
                            for event in events {
                                self.enqueue(event);
                            }
                            parsed?;
                            if let Some(message) = self.pending.pop_front() {
                                return Ok(message);
                            }
                            return Err(McpError::Transport(
                                "MCP server closed its response stream".to_owned(),
                            ));
                        }
                    }
                }
            }
            Err(McpError::Transport(
                "MCP server returned no response".to_owned(),
            ))
        })
    }

    fn close<'a>(&'a mut self) -> BoxFuture<'a, Result<(), McpError>> {
        Box::pin(async move {
            self.stream = None;
            self.pending.clear();
            if self.session_id.is_some() {
                let builder = self.client.delete(&self.url);
                let request = self.with_headers(builder);
                self.session_id = None;
                let _ = request.send().await;
            }
            Ok(())
        })
    }
}
