#![allow(dead_code)]
// Support for the real-binary end-to-end test: a local model endpoint and a managed server process.
use std::fs;
use std::io::Read;
use std::net::TcpListener;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderMap, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use reqwest::{Client, Method, RequestBuilder};
use serde_json::{Value, json};

pub const FAKE_REPLY: &str = "hola desde el fake";
pub const FAKE_API_KEY: &str = "e2e-test-key";
pub const FAKE_MODEL: &str = "fake-model";

#[derive(Clone, Debug)]
pub struct RecordedRequest {
    pub path: String,
    pub authorization: String,
    pub body: Value,
}

#[derive(Clone, Default)]
pub struct FakeLlmState {
    requests: Arc<Mutex<Vec<RecordedRequest>>>,
}

impl FakeLlmState {
    pub fn requests(&self) -> Vec<RecordedRequest> {
        self.requests.lock().expect("fake model requests").clone()
    }
    pub fn chat_requests(&self) -> Vec<RecordedRequest> {
        self.requests()
            .into_iter()
            .filter(|request| request.path == "/v1/chat/completions")
            .collect()
    }
}

fn record(state: &FakeLlmState, uri: &Uri, headers: &HeaderMap, body: Value) {
    let authorization = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    state
        .requests
        .lock()
        .expect("fake model requests")
        .push(RecordedRequest {
            path: uri.path().to_owned(),
            authorization,
            body,
        });
}

async fn chat_completions(
    State(state): State<FakeLlmState>,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let request: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let can_send = request["tools"].as_array().is_some_and(|tools| {
        tools
            .iter()
            .any(|tool| tool["function"]["name"] == "send_message")
    });
    record(&state, &uri, &headers, request);
    let delta = if can_send {
        let arguments = json!({"kind": "message", "bubbles": [{"text": FAKE_REPLY}]}).to_string();
        json!({"role": "assistant", "tool_calls": [{"index": 0, "id": "call_e2e", "type": "function",
            "function": {"name": "send_message", "arguments": arguments}}]})
    } else {
        json!({"role": "assistant", "content": FAKE_REPLY})
    };
    let first = json!({"id": "chatcmpl-e2e", "object": "chat.completion.chunk",
        "choices": [{"index": 0, "delta": delta, "finish_reason": null}]});
    let last = "{\"id\":\"chatcmpl-e2e\",\"object\":\"chat.completion.chunk\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}";
    let payload = format!("data: {first}\n\ndata: {last}\n\ndata: [DONE]\n\n");
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "text/event-stream"),
            (header::CACHE_CONTROL, "no-cache"),
        ],
        payload,
    )
        .into_response()
}

async fn models(State(state): State<FakeLlmState>, uri: Uri, headers: HeaderMap) -> Json<Value> {
    record(&state, &uri, &headers, Value::Null);
    Json(json!({
        "object": "list",
        "data": [{ "id": FAKE_MODEL, "object": "model", "owned_by": "local" }]
    }))
}

pub struct FakeLlm {
    pub base_url: String,
    pub state: FakeLlmState,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for FakeLlm {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub async fn start_fake_llm() -> FakeLlm {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind fake model");
    let addr = listener.local_addr().expect("fake model address");
    let state = FakeLlmState::default();
    let app = Router::new()
        .route("/v1/chat/completions", post(chat_completions))
        .route("/v1/models", get(models))
        .with_state(state.clone())
        .layer(DefaultBodyLimit::max(8 * 1024 * 1024));
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    FakeLlm {
        base_url: format!("http://{addr}/v1"),
        state,
        task,
    }
}

pub fn e2e_env(fake_base_url: &str) -> Vec<(String, String)> {
    vec![
        ("OPENAI_API_KEY".to_owned(), FAKE_API_KEY.to_owned()),
        ("API_KEY".to_owned(), FAKE_API_KEY.to_owned()),
        ("OPENAI_BASE_URL".to_owned(), fake_base_url.to_owned()),
        ("BASE_URL".to_owned(), fake_base_url.to_owned()),
        ("KOU_TELEMETRY_URL".to_owned(), "off".to_owned()),
        ("KOU_TZ".to_owned(), "UTC".to_owned()),
    ]
}

pub fn free_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
    listener.local_addr().expect("ephemeral address").port()
}

fn apply_e2e_env(command: &mut Command, envs: &[(String, String)]) {
    for key in [
        "KOU_PROVIDERS",
        "KOU_CONNECTOR_SOURCES",
        "KOU_CONNECTOR_SOURCE",
        "DATA_DIR",
        "MEMORY_DIR",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
    ] {
        command.env_remove(key);
    }
    command
        .env("NO_PROXY", "127.0.0.1,localhost")
        .env("no_proxy", "127.0.0.1,localhost");
    for (key, value) in envs {
        command.env(key, value);
    }
}

pub fn run_kou(cwd: &Path, args: &[&str], envs: &[(String, String)]) -> Result<String, String> {
    let mut command = Command::new(env!("CARGO_BIN_EXE_kou"));
    command.args(args).current_dir(cwd);
    apply_e2e_env(&mut command, envs);
    let output = command
        .output()
        .map_err(|error| format!("could not run kou {}: {error}", args.join(" ")))?;
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    if !output.status.success() {
        return Err(format!(
            "kou {} failed with {}\nstdout:\n{stdout}\nstderr:\n{stderr}",
            args.join(" "),
            output.status
        ));
    }
    Ok(stdout)
}

fn capture_stream(
    mut stream: impl Read + Send + 'static,
    sink: Arc<Mutex<String>>,
) -> JoinHandle<()> {
    std::thread::spawn(move || {
        let mut buffer = [0u8; 4096];
        loop {
            match stream.read(&mut buffer) {
                Ok(0) | Err(_) => break,
                Ok(read) => sink
                    .lock()
                    .expect("server log buffer")
                    .push_str(&String::from_utf8_lossy(&buffer[..read])),
            }
        }
    })
}

pub struct ServerProcess {
    pub base_url: String,
    child: Child,
    stdout: Arc<Mutex<String>>,
    stderr: Arc<Mutex<String>>,
    readers: Vec<JoinHandle<()>>,
    stopped: bool,
}

impl ServerProcess {
    pub fn spawn(cwd: &Path, port: u16, envs: &[(String, String)]) -> Result<Self, String> {
        let mut command = Command::new(env!("CARGO_BIN_EXE_kou"));
        command
            .arg("serve")
            .current_dir(cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        apply_e2e_env(&mut command, envs);
        let mut child = command
            .spawn()
            .map_err(|error| format!("could not start kou serve: {error}"))?;
        let stdout = Arc::new(Mutex::new(String::new()));
        let stderr = Arc::new(Mutex::new(String::new()));
        let mut readers = Vec::new();
        if let Some(stream) = child.stdout.take() {
            readers.push(capture_stream(stream, stdout.clone()));
        }
        if let Some(stream) = child.stderr.take() {
            readers.push(capture_stream(stream, stderr.clone()));
        }
        Ok(Self {
            base_url: format!("http://127.0.0.1:{port}"),
            child,
            stdout,
            stderr,
            readers,
            stopped: false,
        })
    }

    pub fn logs(&self) -> String {
        let stdout = self.stdout.lock().expect("server stdout").clone();
        let stderr = self.stderr.lock().expect("server stderr").clone();
        format!("stdout:\n{stdout}\nstderr:\n{stderr}")
    }

    pub async fn wait_healthy(
        &mut self,
        client: &Client,
        timeout: Duration,
    ) -> Result<Value, String> {
        let deadline = tokio::time::Instant::now() + timeout;
        let url = format!("{}/health", self.base_url);
        loop {
            if let Ok(Some(status)) = self.child.try_wait() {
                std::thread::sleep(Duration::from_millis(80));
                return Err(format!(
                    "server exited early with {status}\n{}",
                    self.logs()
                ));
            }
            if let Ok(response) = client
                .get(&url)
                .timeout(Duration::from_millis(800))
                .send()
                .await
                && response.status().is_success()
            {
                return response
                    .json::<Value>()
                    .await
                    .map_err(|error| format!("invalid health response: {error}"));
            }
            if tokio::time::Instant::now() >= deadline {
                return Err(format!(
                    "server did not answer /health within {timeout:?}\n{}",
                    self.logs()
                ));
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    pub fn stop(&mut self) {
        if self.stopped {
            return;
        }
        self.stopped = true;
        let _ = self.child.kill();
        let _ = self.child.wait();
        for reader in self.readers.drain(..) {
            let _ = reader.join();
        }
    }
}

impl Drop for ServerProcess {
    fn drop(&mut self) {
        self.stop();
    }
}

pub async fn call_json(
    client: &Client,
    method: Method,
    url: &str,
    bearer: Option<&str>,
    body: Option<&Value>,
) -> (u16, Value) {
    let mut request = client.request(method, url);
    if let Some(token) = bearer {
        request = request.bearer_auth(token);
    }
    if let Some(body) = body {
        request = request.json(body);
    }
    let response = request
        .send()
        .await
        .unwrap_or_else(|e| panic!("{url}: {e}"));
    parse_json(url, response).await
}

async fn parse_json(url: &str, response: reqwest::Response) -> (u16, Value) {
    let status = response.status().as_u16();
    let bytes = response
        .bytes()
        .await
        .unwrap_or_else(|e| panic!("{url} body: {e}"));
    let value = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()));
    (status, value)
}

pub struct Api<'a> {
    pub client: &'a Client,
    pub base: String,
    pub token: String,
}

impl<'a> Api<'a> {
    pub fn url(&self, path: &str) -> String {
        format!("{}{}", self.base, path)
    }
    pub fn request(&self, method: Method, path: &str) -> RequestBuilder {
        self.client
            .request(method, self.url(path))
            .bearer_auth(&self.token)
    }
    pub async fn get(&self, path: &str) -> (u16, Value) {
        call_json(
            self.client,
            Method::GET,
            &self.url(path),
            Some(&self.token),
            None,
        )
        .await
    }
    pub async fn post(&self, path: &str, body: Value) -> (u16, Value) {
        call_json(
            self.client,
            Method::POST,
            &self.url(path),
            Some(&self.token),
            Some(&body),
        )
        .await
    }
    pub async fn post_empty(&self, path: &str) -> (u16, Value) {
        call_json(
            self.client,
            Method::POST,
            &self.url(path),
            Some(&self.token),
            None,
        )
        .await
    }
    pub async fn upload_bytes(&self, path: &str, content_type: &str, body: &[u8]) -> (u16, Value) {
        let url = self.url(path);
        let response = self
            .request(Method::POST, path)
            .header("content-type", content_type)
            .body(body.to_vec())
            .send()
            .await
            .unwrap_or_else(|e| panic!("{url}: {e}"));
        parse_json(&url, response).await
    }
}

pub fn write_workspace(cwd: &Path, port: u16, fake_base_url: &str) {
    let config = json!({
        "dataDir": "./data",
        "modelProfiles": {
            "default": { "name": "Default", "primary": { "provider": "openai", "model": FAKE_MODEL } }
        },
        "gateway": { "push": { "host": "127.0.0.1", "port": port } }
    });
    let providers = json!({
        "openai": {
            "api": "openai-completions", "baseURL": fake_base_url,
            "apiKeyEnv": "OPENAI_API_KEY", "models": [FAKE_MODEL]
        }
    });
    fs::write(
        cwd.join("kou.config.json"),
        serde_json::to_string_pretty(&config).unwrap(),
    )
    .unwrap();
    fs::write(
        cwd.join("providers.json"),
        serde_json::to_string_pretty(&providers).unwrap(),
    )
    .unwrap();
}

pub fn text_of(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|part| part["text"].as_str())
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    }
}

pub fn history_has(history: &Value, role: &str, text: &str) -> bool {
    history["messages"].as_array().is_some_and(|items| {
        items
            .iter()
            .any(|m| m["role"].as_str() == Some(role) && m["text"].as_str() == Some(text))
    })
}

pub fn sessions_contain(sessions: &Value, id: &str) -> bool {
    sessions["sessions"]
        .as_array()
        .is_some_and(|items| items.iter().any(|item| item["id"].as_str() == Some(id)))
}
