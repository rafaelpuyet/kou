//! One running client and its line-by-line JSON-RPC conversation.
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{Map, Value, json};
use tokio::sync::{mpsc, oneshot};

use super::client::{NativeClientId, NativeFailure, native_error};
use super::process::{Program, Spawned, drain_stream, read_lines};
use crate::llm::stream::StreamError;

#[derive(Debug, Clone, Default)]
pub struct RpcError {
    pub code: Option<Value>,
    pub data: Value,
}

impl RpcError {
    pub fn code(&self) -> Option<i64> {
        match &self.code {
            Some(Value::Number(number)) => number.as_i64(),
            Some(Value::String(text)) => text.trim().parse().ok(),
            _ => None,
        }
    }

    pub fn code_text(&self) -> String {
        match &self.code {
            Some(Value::Number(number)) => number.to_string(),
            Some(Value::String(text)) => text.clone(),
            Some(other) => other.to_string(),
            None => "unknown".to_owned(),
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct RpcMessage {
    pub id: Option<Value>,
    pub method: Option<String>,
    pub params: Value,
    pub result: Value,
    pub error: Option<RpcError>,
}

impl RpcMessage {
    fn from_value(value: &Value) -> Self {
        let id = value.get("id").filter(|id| !id.is_null()).cloned();
        let method = value
            .get("method")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let params = value.get("params").cloned().unwrap_or_else(|| json!({}));
        let result = value.get("result").cloned().unwrap_or_else(|| json!({}));
        let error = value
            .get("error")
            .and_then(Value::as_object)
            .map(|error| RpcError {
                code: error.get("code").cloned(),
                data: error.get("data").cloned().unwrap_or(Value::Null),
            });
        RpcMessage {
            id,
            method,
            params,
            result,
            error,
        }
    }
}

type FailureOf = Arc<dyn Fn(&RpcError) -> Option<StreamError> + Send + Sync>;

pub struct RpcOptions {
    pub client: NativeClientId,
    /// How the program is called in an error.
    pub label: String,
    /// Fields every message carries.
    pub envelope: Option<Value>,
    /// Error codes with a meaning of their own.
    pub codes: BTreeMap<i64, NativeFailure>,
    /// The failure an error describes in its own words, when it does.
    pub failure_of: Option<FailureOf>,
    pub on_message: Arc<dyn Fn(RpcMessage) + Send + Sync>,
    pub on_end: Arc<dyn Fn(StreamError) + Send + Sync>,
}

type Pending = Arc<Mutex<BTreeMap<u64, oneshot::Sender<Result<Value, StreamError>>>>>;

pub struct ProgramRpc {
    client: NativeClientId,
    label: String,
    envelope: Option<Map<String, Value>>,
    codes: BTreeMap<i64, NativeFailure>,
    failure_of: Option<FailureOf>,
    on_message: Arc<dyn Fn(RpcMessage) + Send + Sync>,
    on_end: Arc<dyn Fn(StreamError) + Send + Sync>,
    pending: Pending,
    next: AtomicU64,
    ended: AtomicBool,
    stdin: mpsc::UnboundedSender<String>,
    program: Option<Arc<Program>>,
}

impl ProgramRpc {
    pub fn new(spawned: Result<Spawned, String>, options: RpcOptions) -> Arc<Self> {
        let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();
        let envelope = options.envelope.and_then(|value| match value {
            Value::Object(map) => Some(map),
            _ => None,
        });
        match spawned {
            Ok(spawned) => {
                let program = Arc::new(spawned.program);
                let rpc = Arc::new(ProgramRpc {
                    client: options.client,
                    label: options.label,
                    envelope,
                    codes: options.codes,
                    failure_of: options.failure_of,
                    on_message: options.on_message,
                    on_end: options.on_end,
                    pending: Arc::new(Mutex::new(BTreeMap::new())),
                    next: AtomicU64::new(0),
                    ended: AtomicBool::new(false),
                    stdin: stdin_tx,
                    program: Some(program.clone()),
                });
                let mut stdin = spawned.stdin;
                tokio::spawn(async move {
                    use tokio::io::AsyncWriteExt;
                    while let Some(line) = stdin_rx.recv().await {
                        if stdin.write_all(line.as_bytes()).await.is_err() {
                            break;
                        }
                        let _ = stdin.flush().await;
                    }
                });
                drain_stream(spawned.stderr);
                let receiver = rpc.clone();
                tokio::spawn(async move {
                    read_lines(
                        spawned.stdout,
                        Arc::new(move |line| receiver.receive(&line)),
                    )
                    .await;
                });
                let ended = rpc.clone();
                super::process::watch_exit(
                    &program,
                    Arc::new(move |_code| {
                        ended.end(NativeFailure::Failed, "stopped before finishing")
                    }),
                );
                rpc
            }
            Err(_) => {
                let rpc = Arc::new(ProgramRpc {
                    client: options.client,
                    label: options.label,
                    envelope,
                    codes: options.codes,
                    failure_of: options.failure_of,
                    on_message: options.on_message,
                    on_end: options.on_end,
                    pending: Arc::new(Mutex::new(BTreeMap::new())),
                    next: AtomicU64::new(0),
                    ended: AtomicBool::new(false),
                    stdin: stdin_tx,
                    program: None,
                });
                rpc.end(NativeFailure::Missing, "could not start");
                rpc
            }
        }
    }

    fn failure(&self, kind: NativeFailure, what: &str) -> StreamError {
        native_error(self.client, kind, format!("{} {}.", self.label, what))
    }

    fn receive(&self, line: &str) {
        if self.ended.load(Ordering::SeqCst) {
            return;
        }
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            return;
        };
        let message = RpcMessage::from_value(&value);
        if message.method.is_some() {
            (self.on_message)(message);
            return;
        }
        let Some(id) = message.id.as_ref().and_then(Value::as_u64) else {
            return;
        };
        let waiting = self
            .pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&id);
        let Some(waiting) = waiting else {
            return;
        };
        if let Some(error) = &message.error {
            let code = error.code();
            let failure = self
                .failure_of
                .as_ref()
                .and_then(|describe| describe(error))
                .unwrap_or_else(|| {
                    let kind = code
                        .and_then(|code| self.codes.get(&code).copied())
                        .unwrap_or(NativeFailure::Failed);
                    self.failure(
                        kind,
                        &format!("rejected the request ({})", error.code_text()),
                    )
                });
            let _ = waiting.send(Err(failure));
            return;
        }
        let _ = waiting.send(Ok(message.result));
    }

    fn end(&self, kind: NativeFailure, what: &str) {
        if self.ended.swap(true, Ordering::SeqCst) {
            return;
        }
        let error = self.failure(kind, what);
        let pending = std::mem::take(
            &mut *self
                .pending
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()),
        );
        for (_, sender) in pending {
            let _ = sender.send(Err(error.clone()));
        }
        (self.on_end)(error);
    }

    pub fn send(&self, message: Value) {
        if self.ended.load(Ordering::SeqCst) {
            return;
        }
        let payload = match (&self.envelope, message) {
            (Some(envelope), Value::Object(fields)) => {
                let mut merged = envelope.clone();
                for (key, value) in fields {
                    merged.insert(key, value);
                }
                Value::Object(merged)
            }
            (_, value) => value,
        };
        if let Ok(line) = serde_json::to_string(&payload) {
            let _ = self.stdin.send(format!("{line}\n"));
        }
    }

    pub async fn call(&self, method: &str, params: Value) -> Result<Value, StreamError> {
        if self.ended.load(Ordering::SeqCst) {
            return Err(self.failure(NativeFailure::Failed, "is closed"));
        }
        let id = self.next.fetch_add(1, Ordering::SeqCst) + 1;
        let (sender, receiver) = oneshot::channel();
        self.pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(id, sender);
        self.send(json!({ "id": id, "method": method, "params": params }));
        match receiver.await {
            Ok(result) => result,
            Err(_) => Err(self.failure(NativeFailure::Failed, "is closed")),
        }
    }

    pub fn close(&self) {
        self.end(NativeFailure::Failed, "was closed");
        if let Some(program) = &self.program {
            program.stop();
        }
    }
}
