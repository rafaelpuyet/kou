use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::AsyncReadExt;
use tokio::process::{Child, Command};

use crate::voice::cohere_transcribe::BoxFuture;

pub trait SidecarSpawner: Send + Sync {
    fn spawn(
        &self,
        binary: &Path,
        args: &[String],
        cwd: &Path,
    ) -> Result<Box<dyn SidecarProcess>, String>;
}

pub trait SidecarProcess: Send + Sync {
    fn is_running(&self) -> bool;
    fn exit_code(&self) -> Option<i32>;
    fn stderr_tail(&self) -> String {
        String::new()
    }
    fn kill(&self);
}

pub trait HealthProbe: Send + Sync {
    fn check<'a>(&'a self, base_url: &'a str) -> BoxFuture<'a, bool>;
}

struct TokioProcess {
    child: Mutex<Option<Child>>,
    stderr: Arc<Mutex<String>>,
}

impl TokioProcess {
    fn with_child<R>(&self, default: R, action: impl FnOnce(&mut Child) -> R) -> R {
        let Ok(mut guard) = self.child.lock() else {
            return default;
        };
        match guard.as_mut() {
            Some(child) => action(child),
            None => default,
        }
    }
}

impl SidecarProcess for TokioProcess {
    fn is_running(&self) -> bool {
        self.with_child(false, |child| matches!(child.try_wait(), Ok(None)))
    }

    fn exit_code(&self) -> Option<i32> {
        self.with_child(None, |child| match child.try_wait() {
            Ok(Some(status)) => Some(status.code().unwrap_or(-1)),
            _ => None,
        })
    }

    fn stderr_tail(&self) -> String {
        self.stderr
            .lock()
            .map(|tail| tail.clone())
            .unwrap_or_default()
    }

    fn kill(&self) {
        let Ok(mut guard) = self.child.lock() else {
            return;
        };
        let Some(mut child) = guard.take() else {
            return;
        };
        let _ = child.start_kill();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let _ = child.wait().await;
            });
        }
    }
}

pub struct TokioSpawner;

impl SidecarSpawner for TokioSpawner {
    fn spawn(
        &self,
        binary: &Path,
        args: &[String],
        cwd: &Path,
    ) -> Result<Box<dyn SidecarProcess>, String> {
        let mut command = Command::new(binary);
        command
            .args(args)
            .current_dir(cwd)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.as_std_mut().creation_flags(0x0800_0000);
        }
        let mut child = command
            .spawn()
            .map_err(|error| format!("local Cohere STT could not start: {error}"))?;
        let tail = Arc::new(Mutex::new(String::new()));
        if let Some(mut stderr) = child.stderr.take() {
            let tail = tail.clone();
            tokio::spawn(async move {
                let mut buffer = [0u8; 4096];
                while let Ok(read) = stderr.read(&mut buffer).await {
                    if read == 0 {
                        break;
                    }
                    if let Ok(mut current) = tail.lock() {
                        current.push_str(&String::from_utf8_lossy(&buffer[..read]));
                        let len = current.len();
                        if len > 2000 {
                            let mut cut = len - 2000;
                            while cut < len && !current.is_char_boundary(cut) {
                                cut += 1;
                            }
                            current.drain(..cut);
                        }
                    }
                }
            });
        }
        Ok(Box::new(TokioProcess {
            child: Mutex::new(Some(child)),
            stderr: tail,
        }))
    }
}

pub struct ReqwestProbe {
    client: reqwest::Client,
}

impl ReqwestProbe {
    pub fn new(client: reqwest::Client) -> Self {
        Self { client }
    }
}

impl HealthProbe for ReqwestProbe {
    fn check<'a>(&'a self, base_url: &'a str) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            let url = format!("{base_url}/health");
            let response = self
                .client
                .get(&url)
                .timeout(Duration::from_secs(2))
                .send()
                .await;
            matches!(response, Ok(response) if response.status().is_success())
        })
    }
}
