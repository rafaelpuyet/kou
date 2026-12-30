use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::voice::cohere_release::{
    CohereServerArgs, RuntimeVariant, cohere_server_args, current_arch, current_platform,
    model_spec, runtime_release,
};
use crate::voice::cohere_runtime::{
    ensure_files, existing_binary, give_up_vulkan, model_dir, pick_runtime,
};
use crate::voice::cohere_transcribe::BoxFuture;
use crate::voice::download::DownloadSources;

pub use crate::voice::cohere_process::{
    HealthProbe, ReqwestProbe, SidecarProcess, SidecarSpawner, TokioSpawner,
};

const START_TIMEOUT: Duration = Duration::from_secs(120);
const IDLE_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const POLL_INTERVAL: Duration = Duration::from_millis(150);

pub type PrepareFn =
    Arc<dyn Fn(String, RuntimeVariant) -> BoxFuture<'static, Result<(), String>> + Send + Sync>;
#[derive(Clone)]
pub struct CohereServerConfig {
    pub data_dir: PathBuf,
    pub variant: RuntimeVariant,
    /// Looks at the computer to choose the variant instead.
    pub pick_variant: bool,
    pub threads: Option<usize>,
    pub idle_timeout: Duration,
    pub start_timeout: Duration,
    pub poll_interval: Duration,
    pub client: reqwest::Client,
    pub sources: DownloadSources,
}

impl CohereServerConfig {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            data_dir: data_dir.into(),
            variant: RuntimeVariant::Cpu,
            pick_variant: false,
            threads: None,
            idle_timeout: IDLE_TIMEOUT,
            start_timeout: START_TIMEOUT,
            poll_interval: POLL_INTERVAL,
            client: reqwest::Client::new(),
            sources: DownloadSources::default(),
        }
    }
}

pub struct CohereServerDeps {
    pub spawner: Arc<dyn SidecarSpawner>,
    pub probe: Arc<dyn HealthProbe>,
    pub prepare: Option<PrepareFn>,
}

struct RunningServer {
    model: String,
    base_url: String,
    process: Box<dyn SidecarProcess>,
}

struct ServerState {
    server: Option<RunningServer>,
    holds: usize,
    generation: u64,
}

struct Inner {
    config: CohereServerConfig,
    spawner: Arc<dyn SidecarSpawner>,
    probe: Arc<dyn HealthProbe>,
    prepare: PrepareFn,
    state: Mutex<ServerState>,
    start_lock: tokio::sync::Mutex<()>,
}

pub struct CohereServer {
    inner: Arc<Inner>,
}

pub struct CohereHold {
    inner: Arc<Inner>,
}

impl Drop for CohereHold {
    fn drop(&mut self) {
        self.inner.release();
    }
}

impl Drop for Inner {
    fn drop(&mut self) {
        if let Ok(mut state) = self.state.lock()
            && let Some(server) = state.server.take()
        {
            server.process.kill();
        }
    }
}

impl Inner {
    fn expire(&self, generation: u64) {
        let process = {
            let Ok(mut state) = self.state.lock() else {
                return;
            };
            if state.generation != generation || state.holds > 0 {
                None
            } else {
                state.generation = state.generation.wrapping_add(1);
                state.server.take().map(|server| server.process)
            }
        };
        if let Some(process) = process {
            process.kill();
        }
    }

    fn release(self: &Arc<Self>) {
        let holds = {
            let Ok(mut state) = self.state.lock() else {
                return;
            };
            state.holds = state.holds.saturating_sub(1);
            state.holds
        };
        if holds == 0 {
            schedule_idle(self);
        }
    }

    async fn start_with_prepare(
        &self,
        model: &str,
        variant: RuntimeVariant,
    ) -> Result<(String, Box<dyn SidecarProcess>), String> {
        (self.prepare)(model.to_owned(), variant).await?;
        self.start_server(model, variant).await
    }

    async fn start_server(
        &self,
        model: &str,
        variant: RuntimeVariant,
    ) -> Result<(String, Box<dyn SidecarProcess>), String> {
        let spec = model_spec(model)?;
        let dir = model_dir(&self.config.data_dir, model);
        let release = runtime_release(current_platform(), variant, current_arch())?;
        let binary = existing_binary(&self.config.data_dir, &release)
            .ok_or_else(|| format!("local Cohere STT: {} is not installed", release.binary))?;
        let port = free_port().await?;
        let threads = self.config.threads.unwrap_or_else(|| {
            std::thread::available_parallelism()
                .map(|value| value.get())
                .unwrap_or(1)
                .clamp(1, 8)
        });
        let args = cohere_server_args(&CohereServerArgs {
            decoder_path: dir.join(spec.decoder).to_string_lossy().into_owned(),
            mmproj_path: dir.join(spec.mmproj).to_string_lossy().into_owned(),
            port,
            threads: threads.max(1),
            variant,
        });
        let cwd = binary
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."));
        let process = self.spawner.spawn(&binary, &args, &cwd)?;
        let base_url = format!("http://127.0.0.1:{port}");
        let deadline = tokio::time::Instant::now() + self.config.start_timeout;
        loop {
            if !process.is_running() {
                let code = process.exit_code();
                let tail = process.stderr_tail();
                process.kill();
                return Err(match code {
                    Some(code) => format!(
                        "local Cohere STT server exited with code {code}: {}",
                        tail_trim(&tail, 500)
                    ),
                    None => "local Cohere STT could not start".to_owned(),
                });
            }
            if tokio::time::Instant::now() >= deadline {
                break;
            }
            if self.probe.check(&base_url).await {
                return Ok((base_url, process));
            }
            tokio::time::sleep(self.config.poll_interval).await;
        }
        process.kill();
        let seconds = self.config.start_timeout.as_millis() as f64 / 1000.0;
        let label = if seconds.fract() == 0.0 {
            (seconds as u64).to_string()
        } else {
            seconds.to_string()
        };
        Err(format!(
            "local Cohere STT server did not become ready within {label} s"
        ))
    }
}

fn tail_trim(value: &str, limit: usize) -> String {
    let trimmed = value.trim();
    let count = trimmed.chars().count();
    if count <= limit {
        trimmed.to_owned()
    } else {
        trimmed.chars().skip(count - limit).collect()
    }
}

fn schedule_idle(inner: &Arc<Inner>) {
    let generation = {
        let Ok(mut state) = inner.state.lock() else {
            return;
        };
        state.generation = state.generation.wrapping_add(1);
        if state.holds > 0 || state.server.is_none() {
            return;
        }
        state.generation
    };
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        let weak = Arc::downgrade(inner);
        let timeout = inner.config.idle_timeout;
        handle.spawn(async move {
            tokio::time::sleep(timeout).await;
            if let Some(inner) = weak.upgrade() {
                inner.expire(generation);
            }
        });
    } else {
        inner.expire(generation);
    }
}

impl CohereServer {
    pub fn new(config: CohereServerConfig, deps: Option<CohereServerDeps>) -> Self {
        let data_dir = config.data_dir.clone();
        let client = config.client.clone();
        let sources = config.sources.clone();
        let deps = deps.unwrap_or_else(|| CohereServerDeps {
            spawner: Arc::new(TokioSpawner),
            probe: Arc::new(ReqwestProbe::new(client.clone())),
            prepare: None,
        });
        let spawner = deps.spawner;
        let probe = deps.probe;
        let prepare = deps.prepare.unwrap_or_else(|| {
            let data_dir = data_dir.clone();
            let client = client.clone();
            let sources = sources.clone();
            Arc::new(move |model, variant| {
                let data_dir = data_dir.clone();
                let client = client.clone();
                let sources = sources.clone();
                Box::pin(async move {
                    ensure_files(&data_dir, &model, variant, &client, &sources, None).await
                })
            })
        });
        Self {
            inner: Arc::new(Inner {
                config,
                spawner,
                probe,
                prepare,
                state: Mutex::new(ServerState {
                    server: None,
                    holds: 0,
                    generation: 0,
                }),
                start_lock: tokio::sync::Mutex::new(()),
            }),
        }
    }

    pub fn hold(&self) -> CohereHold {
        if let Ok(mut state) = self.inner.state.lock() {
            state.holds += 1;
            state.generation = state.generation.wrapping_add(1);
        }
        CohereHold {
            inner: self.inner.clone(),
        }
    }

    pub async fn ensure_server(&self, model: &str) -> Result<String, String> {
        let _guard = self.inner.start_lock.lock().await;
        {
            let mut state = self
                .inner
                .state
                .lock()
                .map_err(|_| "local Cohere STT state is unavailable".to_owned())?;
            let existing = state.server.as_ref().map(|server| {
                (
                    server.model.clone(),
                    server.base_url.clone(),
                    server.process.is_running(),
                )
            });
            match existing {
                Some((existing_model, base_url, true)) if existing_model == model => {
                    drop(state);
                    schedule_idle(&self.inner);
                    return Ok(base_url);
                }
                Some((_, _, true)) => {
                    let old = state.server.take();
                    drop(state);
                    if let Some(old) = old {
                        old.process.kill();
                    }
                }
                Some((_, _, false)) => {
                    state.server = None;
                }
                None => {}
            }
        }
        let config = &self.inner.config;
        let variant = if config.pick_variant {
            pick_runtime(&config.data_dir, model, &config.client, &config.sources).await
        } else {
            config.variant
        };
        let started = match self.inner.start_with_prepare(model, variant).await {
            Ok(started) => started,
            Err(error) if variant == RuntimeVariant::Vulkan => {
                crate::log_warn!(
                    "[voice] the graphics card did not start local transcription, using the processor: {error}"
                );
                if config.pick_variant {
                    give_up_vulkan().await;
                }
                self.inner
                    .start_with_prepare(model, RuntimeVariant::Cpu)
                    .await?
            }
            Err(error) => return Err(error),
        };
        let (base_url, process) = started;
        {
            let mut state = self
                .inner
                .state
                .lock()
                .map_err(|_| "local Cohere STT state is unavailable".to_owned())?;
            if let Some(old) = state.server.take() {
                old.process.kill();
            }
            state.server = Some(RunningServer {
                model: model.to_owned(),
                base_url: base_url.clone(),
                process,
            });
        }
        schedule_idle(&self.inner);
        Ok(base_url)
    }
}

async fn free_port() -> Result<u16, String> {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|error| format!("local Cohere STT could not find a free port: {error}"))?;
    let port = listener
        .local_addr()
        .map_err(|error| format!("local Cohere STT could not find a free port: {error}"))?
        .port();
    drop(listener);
    Ok(port)
}
