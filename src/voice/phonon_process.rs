use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{oneshot, watch};

use crate::voice::cohere_transcribe::BoxFuture;

const READY_TIMEOUT_MS: u64 = 30_000;
const SYNTHESIS_BASE_TIMEOUT_MS: u64 = 15_000;

/// Long texts take longer, also on a busy computer.
pub fn synthesis_limit(base_ms: u64, text: &str) -> u64 {
    base_ms + text.encode_utf16().count() as u64 * 100
}

/// Line-oriented transport behind the resident voice protocol.
pub trait LineChannel: Send + Sync {
    fn send_line(&self, line: String) -> BoxFuture<'_, Result<(), String>>;
    fn recv_line(&self) -> BoxFuture<'_, Result<String, String>>;
    fn close(&self);
}

/// One resident worker: load once, then acknowledge each finished WAV in order.
pub trait PhononWorker: Send + Sync {
    fn wait_ready(&self) -> BoxFuture<'_, Result<(), String>>;
    fn synthesize<'a>(
        &'a self,
        text: &'a str,
        output: &'a Path,
    ) -> BoxFuture<'a, Result<(), String>>;
    fn retire(&self);
    fn close(&self);
    fn is_closed(&self) -> bool;
}

struct ProcessChannel {
    stdin: tokio::sync::Mutex<Option<tokio::process::ChildStdin>>,
    stdout: tokio::sync::Mutex<BufReader<tokio::process::ChildStdout>>,
    child: Mutex<Option<Child>>,
}

impl LineChannel for ProcessChannel {
    fn send_line(&self, line: String) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let mut guard = self.stdin.lock().await;
            let Some(stdin) = guard.as_mut() else {
                return Err("Voice process closed".to_owned());
            };
            stdin
                .write_all(line.as_bytes())
                .await
                .map_err(|error| error.to_string())?;
            stdin
                .write_all(b"\n")
                .await
                .map_err(|error| error.to_string())?;
            stdin.flush().await.map_err(|error| error.to_string())
        })
    }

    fn recv_line(&self) -> BoxFuture<'_, Result<String, String>> {
        Box::pin(async move {
            let mut guard = self.stdout.lock().await;
            let mut buffer = String::new();
            match guard.read_line(&mut buffer).await {
                Ok(0) => Err("Voice process closed".to_owned()),
                Ok(_) => Ok(buffer.trim_end_matches(['\r', '\n']).to_owned()),
                Err(error) => Err(error.to_string()),
            }
        })
    }

    fn close(&self) {
        if let Ok(mut guard) = self.stdin.try_lock() {
            guard.take();
        }
        let child = self.child.lock().ok().and_then(|mut guard| guard.take());
        if let Some(mut child) = child {
            let _ = child.start_kill();
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(async move {
                    let _ = child.wait().await;
                });
            }
        }
    }
}

struct Inner {
    channel: Arc<dyn LineChannel>,
    closed: AtomicBool,
    pending: Mutex<Option<oneshot::Sender<String>>>,
    tail: tokio::sync::Mutex<()>,
    ready_tx: watch::Sender<Option<Result<(), String>>>,
    ready_rx: watch::Receiver<Option<Result<(), String>>>,
}

impl Inner {
    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    fn arm_reply(&self) -> Result<oneshot::Receiver<String>, String> {
        if self.is_closed() {
            return Err("Voice process closed".to_owned());
        }
        let (sender, receiver) = oneshot::channel();
        let mut pending = self
            .pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *pending = Some(sender);
        Ok(receiver)
    }

    async fn await_reply(
        &self,
        expected: &str,
        timeout: Duration,
        receiver: oneshot::Receiver<String>,
    ) -> Result<(), String> {
        match tokio::time::timeout(timeout, receiver).await {
            Ok(Ok(line)) => {
                if line == expected {
                    Ok(())
                } else {
                    self.close();
                    Err("Voice process stopped".to_owned())
                }
            }
            Ok(Err(_)) => {
                self.close();
                Err("Voice process stopped".to_owned())
            }
            Err(_) => {
                if let Ok(mut pending) = self.pending.lock() {
                    pending.take();
                }
                self.close();
                Err(format!(
                    "Voice process gave no answer in {} ms",
                    timeout.as_millis()
                ))
            }
        }
    }

    fn close(&self) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        let sender = self
            .pending
            .lock()
            .ok()
            .and_then(|mut pending| pending.take());
        if let Some(sender) = sender {
            let _ = sender.send(String::new());
        }
        self.channel.close();
    }

    async fn wait_ready(&self) -> Result<(), String> {
        let mut receiver = self.ready_rx.clone();
        loop {
            if let Some(result) = receiver.borrow_and_update().clone() {
                return result;
            }
            if receiver.changed().await.is_err() {
                return Err("Voice process closed".to_owned());
            }
        }
    }
}

#[derive(Clone)]
pub struct PhononProcess {
    inner: Arc<Inner>,
}

impl PhononProcess {
    /// Builds a protocol worker over an injected line channel, used by tests without the binary.
    pub fn from_channel(channel: Arc<dyn LineChannel>) -> Result<Self, String> {
        let (ready_tx, ready_rx) = watch::channel(None);
        let inner = Arc::new(Inner {
            channel,
            closed: AtomicBool::new(false),
            pending: Mutex::new(None),
            tail: tokio::sync::Mutex::new(()),
            ready_tx,
            ready_rx,
        });
        let ready_reply = inner.arm_reply()?;
        let reader_inner = inner.clone();
        tokio::spawn(async move {
            loop {
                match reader_inner.channel.recv_line().await {
                    Ok(line) => {
                        let sender = reader_inner
                            .pending
                            .lock()
                            .ok()
                            .and_then(|mut pending| pending.take());
                        if let Some(sender) = sender {
                            let _ = sender.send(line);
                        }
                    }
                    Err(_) => {
                        reader_inner.close();
                        break;
                    }
                }
            }
        });
        let ready_inner = inner.clone();
        tokio::spawn(async move {
            let result = ready_inner
                .await_reply(
                    "ready",
                    Duration::from_millis(READY_TIMEOUT_MS),
                    ready_reply,
                )
                .await;
            ready_inner.ready_tx.send_replace(Some(result));
        });
        Ok(Self { inner })
    }

    pub fn spawn(binary: &Path, args: &[String]) -> Result<Self, String> {
        let mut command = Command::new(binary);
        command
            .args(args)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.as_std_mut().creation_flags(0x0800_0000);
        }
        let mut child = command
            .spawn()
            .map_err(|error| format!("Voice process could not start: {error}"))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "Voice process has no input".to_owned())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Voice process has no output".to_owned())?;
        let channel = Arc::new(ProcessChannel {
            stdin: tokio::sync::Mutex::new(Some(stdin)),
            stdout: tokio::sync::Mutex::new(BufReader::new(stdout)),
            child: Mutex::new(Some(child)),
        });
        Self::from_channel(channel)
    }

    pub fn synthesize(&self, text: &str, output: &Path) -> BoxFuture<'_, Result<(), String>> {
        let inner = self.inner.clone();
        let text = text.to_owned();
        let output = output.to_path_buf();
        Box::pin(async move {
            let _guard = inner.tail.lock().await;
            inner.wait_ready().await?;
            if inner.is_closed() {
                return Err("Voice process closed".to_owned());
            }
            let timeout = Duration::from_millis(synthesis_limit(SYNTHESIS_BASE_TIMEOUT_MS, &text));
            let reply = inner.arm_reply()?;
            let line = serde_json::to_string(&[text.as_str(), output.to_string_lossy().as_ref()])
                .map_err(|error| error.to_string())?;
            if inner.channel.send_line(line).await.is_err() {
                inner.close();
            }
            inner.await_reply("done", timeout, reply).await
        })
    }

    pub fn close(&self) {
        self.inner.close();
    }

    pub fn retire(&self) {
        let inner = self.inner.clone();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let _guard = inner.tail.lock().await;
                inner.close();
            });
        } else {
            inner.close();
        }
    }
}

impl PhononWorker for PhononProcess {
    fn wait_ready(&self) -> BoxFuture<'_, Result<(), String>> {
        let inner = self.inner.clone();
        Box::pin(async move { inner.wait_ready().await })
    }

    fn synthesize<'a>(
        &'a self,
        text: &'a str,
        output: &'a Path,
    ) -> BoxFuture<'a, Result<(), String>> {
        PhononProcess::synthesize(self, text, output)
    }

    fn retire(&self) {
        PhononProcess::retire(self);
    }

    fn close(&self) {
        PhononProcess::close(self);
    }

    fn is_closed(&self) -> bool {
        self.inner.is_closed()
    }
}
