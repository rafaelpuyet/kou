//! The HTTP boundary behind one model call: a whole-body request for compatibility and an
//! incremental streaming request that hands response text over as it arrives.
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use std::time::Duration;

use futures_util::StreamExt;

use super::loop_bounds::{LoopTimeouts, resolve_loop_timeouts};
use super::loop_stream::{ModelCallCap, ModelCallTimeoutError};

/// The HTTP call, so tests can answer without a socket.
pub trait Transport: Send + Sync {
    /// Where each model request is counted; `None` leaves the ledger alone.
    fn usage_dir(&self) -> Option<&Path> {
        None
    }

    fn post(
        &self,
        url: &str,
        headers: BTreeMap<String, String>,
        body: Vec<u8>,
    ) -> impl std::future::Future<Output = Result<TransportResponse, String>> + Send;

    /// The streaming form: `on_chunk` receives response text as it arrives. A transport that only
    /// answers whole bodies keeps working through this default, which hands the body over once.
    fn post_stream<'a>(
        &'a self,
        url: &'a str,
        headers: BTreeMap<String, String>,
        body: Vec<u8>,
        on_chunk: &'a mut (dyn FnMut(&str) + Send),
    ) -> impl std::future::Future<Output = Result<TransportStreamResponse, String>> + Send {
        async move {
            let response = self.post(url, headers, body).await?;
            if (200..300).contains(&response.status) {
                on_chunk(&response.body);
                Ok(TransportStreamResponse {
                    status: response.status,
                    body: String::new(),
                })
            } else {
                Ok(TransportStreamResponse {
                    status: response.status,
                    body: response.body,
                })
            }
        }
    }
}

pub struct TransportResponse {
    pub status: u16,
    pub body: String,
}

/// What a streaming call returns: the status, and the body only when it was an error.
pub struct TransportStreamResponse {
    pub status: u16,
    pub body: String,
}

/// `reqwest` over the system TLS stack.
#[derive(Debug, Clone)]
pub struct HttpTransport {
    client: Option<reqwest::Client>,
    timeouts: LoopTimeouts,
    usage_dir: Option<PathBuf>,
}

impl Default for HttpTransport {
    fn default() -> Self {
        HttpTransport::shared()
    }
}

impl HttpTransport {
    pub fn new(client: reqwest::Client) -> Self {
        HttpTransport {
            client: Some(client),
            timeouts: resolve_loop_timeouts(|name| std::env::var(name).ok()),
            usage_dir: None,
        }
    }

    pub fn shared() -> Self {
        HttpTransport {
            client: Some(
                reqwest::Client::builder()
                    .user_agent(concat!("kou/", env!("CARGO_PKG_VERSION")))
                    .build()
                    .unwrap_or_default(),
            ),
            timeouts: resolve_loop_timeouts(|name| std::env::var(name).ok()),
            usage_dir: None,
        }
    }

    pub fn counting_in(mut self, data_dir: &Path) -> Self {
        self.usage_dir = Some(data_dir.to_path_buf());
        self
    }

    pub fn with_timeouts(mut self, timeouts: LoopTimeouts) -> Self {
        self.timeouts = timeouts;
        self
    }
}

impl Transport for HttpTransport {
    fn usage_dir(&self) -> Option<&Path> {
        self.usage_dir.as_deref()
    }

    async fn post(
        &self,
        url: &str,
        headers: BTreeMap<String, String>,
        body: Vec<u8>,
    ) -> Result<TransportResponse, String> {
        let client = self.client.clone().unwrap_or_default();
        let mut request = client.post(url).body(body);
        for (name, value) in headers {
            request = request.header(name, value);
        }
        let response = request.send().await.map_err(|error| error.to_string())?;
        let status = response.status().as_u16();
        let body = response.text().await.map_err(|error| error.to_string())?;
        Ok(TransportResponse { status, body })
    }

    async fn post_stream<'a>(
        &'a self,
        url: &'a str,
        headers: BTreeMap<String, String>,
        body: Vec<u8>,
        on_chunk: &'a mut (dyn FnMut(&str) + Send),
    ) -> Result<TransportStreamResponse, String> {
        let client = self.client.clone().unwrap_or_default();
        let mut request = client.post(url).body(body);
        for (name, value) in headers {
            request = request.header(name, value);
        }
        let started = tokio::time::Instant::now();
        let step_ms = self.timeouts.step_ms;
        let response = tokio::time::timeout(Duration::from_millis(step_ms), request.send())
            .await
            .map_err(|_| ModelCallTimeoutError::new(ModelCallCap::Step, step_ms).to_string())?
            .map_err(|error| error.to_string())?;
        let status = response.status().as_u16();
        if !(200..300).contains(&status) {
            let remaining = Duration::from_millis(step_ms).saturating_sub(started.elapsed());
            let body = tokio::time::timeout(remaining, response.text())
                .await
                .map_err(|_| ModelCallTimeoutError::new(ModelCallCap::Step, step_ms).to_string())?
                .map_err(|error| error.to_string())?;
            return Ok(TransportStreamResponse { status, body });
        }
        let mut stream = response.bytes_stream();
        let mut pending = Vec::new();
        let mut first = true;
        loop {
            let elapsed = started.elapsed();
            let step_left = Duration::from_millis(step_ms).saturating_sub(elapsed);
            let limit_ms = if first {
                self.timeouts.first_chunk_ms
            } else {
                self.timeouts.chunk_ms
            };
            let wait = step_left.min(Duration::from_millis(limit_ms));
            let next = match tokio::time::timeout(wait, stream.next()).await {
                Ok(next) => next,
                Err(_) => {
                    let cap = if step_left <= Duration::from_millis(limit_ms) {
                        ModelCallCap::Step
                    } else if first {
                        ModelCallCap::FirstChunk
                    } else {
                        ModelCallCap::Chunk
                    };
                    let ms = if cap == ModelCallCap::Step {
                        step_ms
                    } else {
                        limit_ms
                    };
                    return Err(ModelCallTimeoutError::new(cap, ms).to_string());
                }
            };
            let Some(chunk) = next else {
                break;
            };
            let chunk = chunk.map_err(|error| error.to_string())?;
            first = false;
            pending.extend_from_slice(&chunk);
            drain_utf8(&mut pending, on_chunk);
        }
        if !pending.is_empty() {
            let text = String::from_utf8_lossy(&pending).into_owned();
            on_chunk(&text);
        }
        Ok(TransportStreamResponse {
            status,
            body: String::new(),
        })
    }
}

fn drain_utf8(pending: &mut Vec<u8>, on_chunk: &mut (dyn FnMut(&str) + Send)) {
    loop {
        match std::str::from_utf8(pending) {
            Ok(text) => {
                if !text.is_empty() {
                    on_chunk(text);
                }
                pending.clear();
                return;
            }
            Err(error) if error.error_len().is_none() => {
                let valid = error.valid_up_to();
                if valid > 0 {
                    if let Ok(text) = std::str::from_utf8(&pending[..valid]) {
                        on_chunk(text);
                    }
                    pending.drain(..valid);
                }
                return;
            }
            Err(error) => {
                let valid = error.valid_up_to();
                let invalid = error.error_len().unwrap_or(1);
                if valid > 0
                    && let Ok(text) = std::str::from_utf8(&pending[..valid])
                {
                    on_chunk(text);
                }
                on_chunk("\u{FFFD}");
                pending.drain(..valid + invalid);
            }
        }
    }
}
