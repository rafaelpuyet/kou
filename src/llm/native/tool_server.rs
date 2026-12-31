//! Offers the harness tools to one run of a client over MCP on the loopback interface.
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderMap, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use base64::Engine;
use futures_util::stream;
use rand::Rng;
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};

use super::claude_media::mcp_result_of;
use super::client::{NativeToolOutput, NativeToolResult};
use crate::llm::messages::ToolDefinition;

const SERVER: &str = "kou";
const PREFIX: &str = "mcp__kou__";
const MAX_BODY_BYTES: usize = 64 * 1024 * 1024;
const MAX_RESULT_CHARS: usize = 500_000;
const KEEP_ALIVE_MS: u64 = 15_000;

pub fn client_tool_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || character == '_' || character == '-' {
                character
            } else {
                '_'
            }
        })
        .collect();
    format!("{PREFIX}{cleaned}")
}

enum Slot {
    Ready(NativeToolOutput),
    Waiting(oneshot::Sender<NativeToolOutput>),
}

enum Wait {
    Ready(NativeToolOutput),
    Pending(oneshot::Receiver<NativeToolOutput>),
}

type OnCall = Arc<dyn Fn(&str, &Value) -> Option<String> + Send + Sync>;

struct ServerState {
    token: String,
    host: String,
    tools: Vec<ToolDefinition>,
    answers: Mutex<HashMap<String, Slot>>,
    on_call: Option<OnCall>,
}

impl ServerState {
    fn answer_for(&self, id: &str) -> Wait {
        let mut answers = self
            .answers
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(slot) = answers.remove(id) {
            match slot {
                Slot::Ready(output) => return Wait::Ready(output),
                Slot::Waiting(sender) => {
                    let (new_sender, receiver) = oneshot::channel();
                    answers.insert(id.to_owned(), Slot::Waiting(new_sender));
                    drop(sender);
                    return Wait::Pending(receiver);
                }
            }
        }
        let (sender, receiver) = oneshot::channel();
        answers.insert(id.to_owned(), Slot::Waiting(sender));
        Wait::Pending(receiver)
    }

    fn answer(&self, results: Vec<NativeToolResult>) {
        let mut answers = self
            .answers
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for result in results {
            let previous = answers.remove(&result.id);
            match previous {
                Some(Slot::Waiting(sender)) => {
                    let _ = sender.send(result.output);
                }
                other => {
                    if let Some(Slot::Waiting(_)) = other {
                        // A stale waiter is replaced; the call that holds it will end.
                    }
                    answers.insert(result.id, Slot::Ready(result.output));
                }
            }
        }
    }
}

fn allowed(state: &ServerState, headers: &HeaderMap) -> bool {
    let host = headers
        .get("host")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    if host != state.host || headers.contains_key("origin") {
        return false;
    }
    let expected = format!("Bearer {}", state.token);
    let given = headers
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    let a = expected.as_bytes();
    let b = given.as_bytes();
    if a.len() != b.len() {
        return false;
    }
    a.iter()
        .zip(b.iter())
        .fold(0u8, |acc, (x, y)| acc | (x ^ y))
        == 0
}

async fn mcp(
    State(state): State<Arc<ServerState>>,
    method: Method,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !allowed(&state, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if method != Method::POST {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }
    if body.len() > MAX_BODY_BYTES {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let Ok(message) = serde_json::from_slice::<Value>(&body) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let Some(id) = message.get("id").filter(|id| !id.is_null()).cloned() else {
        return StatusCode::ACCEPTED.into_response();
    };
    let method_name = message.get("method").and_then(Value::as_str).unwrap_or("");
    let params = message.get("params").cloned().unwrap_or_else(|| json!({}));
    if method_name == "tools/call" {
        return call_tool(&state, id, &params).await;
    }
    let result = match method_name {
        "initialize" => Some(json!({
            "protocolVersion": params.get("protocolVersion").cloned().unwrap_or(Value::Null),
            "capabilities": { "tools": {} },
            "serverInfo": { "name": SERVER, "version": "1" }
        })),
        "tools/list" => Some(json!({
            "tools": state.tools.iter().map(|tool| json!({
                "name": tool.function.name,
                "description": tool.function.description.clone().unwrap_or_default(),
                "inputSchema": tool.function.parameters,
                "_meta": { "anthropic/maxResultSizeChars": MAX_RESULT_CHARS }
            })).collect::<Vec<_>>()
        })),
        "ping" => Some(json!({})),
        _ => None,
    };
    let payload = match result {
        Some(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
        None => json!({
            "jsonrpc": "2.0", "id": id,
            "error": { "code": -32601, "message": "unknown method" }
        }),
    };
    let mut response = axum::Json(payload).into_response();
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static("application/json"),
    );
    response
}

fn sse_payload(payload: Value) -> Response {
    let body = format!("event: message\ndata: {payload}\n\n");
    let mut response = (StatusCode::OK, body).into_response();
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static("text/event-stream"),
    );
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    response
}

fn sse_response(id: Value, result: Value) -> Response {
    sse_payload(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
}

async fn call_tool(state: &Arc<ServerState>, id: Value, params: &Value) -> Response {
    let call_id = params
        .get("_meta")
        .and_then(|meta| meta.get("claudecode/toolUseId"))
        .and_then(Value::as_str)
        .map(str::to_owned)
        .or_else(|| {
            state.on_call.as_ref().and_then(|on_call| {
                let name = params.get("name").and_then(Value::as_str).unwrap_or("");
                let arguments = params
                    .get("arguments")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                on_call(name, &arguments)
            })
        });
    let Some(call_id) = call_id else {
        return sse_payload(json!({
            "jsonrpc": "2.0", "id": id,
            "error": { "code": -32602, "message": "unknown call" }
        }));
    };
    let wait = state.answer_for(&call_id);
    match wait {
        Wait::Ready(output) => {
            let result = mcp_result_of(&output);
            sse_response(id, result)
        }
        Wait::Pending(receiver) => {
            let (tx, rx) = mpsc::channel::<Bytes>(8);
            let _ = tx.send(Bytes::from_static(b": waiting\n\n")).await;
            tokio::spawn(async move {
                let mut receiver = receiver;
                let mut ticker =
                    tokio::time::interval(std::time::Duration::from_millis(KEEP_ALIVE_MS));
                ticker.tick().await;
                loop {
                    tokio::select! {
                        output = &mut receiver => {
                            if let Ok(output) = output {
                                let result = mcp_result_of(&output);
                                let line = format!(
                                    "event: message\ndata: {}\n\n",
                                    json!({ "jsonrpc": "2.0", "id": id, "result": result })
                                );
                                let _ = tx.send(Bytes::from(line)).await;
                            }
                            break;
                        }
                        _ = ticker.tick() => {
                            if tx.send(Bytes::from_static(b": waiting\n\n")).await.is_err() {
                                break;
                            }
                        }
                    }
                }
            });
            let stream = stream::unfold(rx, |mut rx| async move {
                rx.recv()
                    .await
                    .map(|chunk| (Ok::<Bytes, std::io::Error>(chunk), rx))
            });
            let mut response = Response::new(Body::from_stream(stream));
            response.headers_mut().insert(
                header::CONTENT_TYPE,
                header::HeaderValue::from_static("text/event-stream"),
            );
            response.headers_mut().insert(
                header::CACHE_CONTROL,
                header::HeaderValue::from_static("no-store"),
            );
            response
        }
    }
}

pub struct ToolServer {
    pub url: String,
    pub token: String,
    names: HashMap<String, String>,
    state: Arc<ServerState>,
    task: tokio::task::JoinHandle<()>,
}

impl ToolServer {
    pub fn config(&self, variable: &str) -> String {
        json!({
            "mcpServers": {
                SERVER: {
                    "type": "http",
                    "url": self.url,
                    "headers": { "authorization": format!("Bearer ${{{variable}}}") }
                }
            }
        })
        .to_string()
    }

    /// The harness name of a tool the client asked for.
    pub fn name_of(&self, client_name: &str) -> String {
        if let Some(name) = self.names.get(client_name) {
            return name.clone();
        }
        client_name
            .strip_prefix(PREFIX)
            .map(str::to_owned)
            .unwrap_or_else(|| client_name.to_owned())
    }

    pub fn answer(&self, results: Vec<NativeToolResult>) {
        self.state.answer(results);
    }

    pub fn close(&self) {
        self.task.abort();
    }
}

/// `on_call` names a call of a client that does not send its id along.
pub async fn serve_tools(
    tools: &[ToolDefinition],
    on_call: Option<OnCall>,
) -> Result<Arc<ToolServer>, String> {
    let mut bytes = [0u8; 32];
    rand::rng().fill(&mut bytes);
    let token = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes);
    let names: HashMap<String, String> = tools
        .iter()
        .map(|tool| {
            (
                client_tool_name(&tool.function.name),
                tool.function.name.clone(),
            )
        })
        .collect();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|error| error.to_string())?;
    let address = listener.local_addr().map_err(|error| error.to_string())?;
    let host = format!("127.0.0.1:{}", address.port());
    let url = format!("http://{host}/mcp");
    let state = Arc::new(ServerState {
        token: token.clone(),
        host,
        tools: tools.to_vec(),
        answers: Mutex::new(HashMap::new()),
        on_call,
    });
    let router = Router::new()
        .route("/mcp", any(mcp))
        .with_state(state.clone())
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES));
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    Ok(Arc::new(ToolServer {
        url,
        token,
        names,
        state,
        task,
    }))
}
