use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::voice::cohere_transcribe::BoxFuture;
use crate::voice::download::DownloadSources;
use crate::voice::phonon_process::{PhononProcess, PhononWorker};
use crate::voice::phonon_runtime::{
    PhononOutcome, PhononRequest, PhononRunner, PhononTarget, ensure_phonon_installed, model_dir,
    phonon_duration_delta, run_phonon, voice_file_path,
};

const IDLE_MS: u64 = 45_000;
const START_RETRY_MS: u64 = 60_000;
/// A longer text would keep the shared worker from the next sentence of a call.
const SHORT_TEXT_UNITS: usize = 500;

pub type ResidentInstall =
    Arc<dyn Fn(PathBuf, PhononTarget) -> BoxFuture<'static, Result<PathBuf, String>> + Send + Sync>;
pub type ResidentStart =
    Arc<dyn Fn(&[String]) -> Result<Arc<dyn PhononWorker>, String> + Send + Sync>;

#[derive(Clone, Default)]
pub struct ResidentDeps {
    pub install: Option<ResidentInstall>,
    pub single: Option<PhononRunner>,
    pub start: Option<ResidentStart>,
}

struct ActiveWorker {
    key: String,
    worker: Arc<dyn PhononWorker>,
}

impl ActiveWorker {
    fn retire(&self) {
        self.worker.retire();
    }

    fn close(&self) {
        self.worker.close();
    }
}

struct ResidentState {
    active: Option<ActiveWorker>,
    holds: usize,
    busy: usize,
    retry_at: Option<Instant>,
    generation: u64,
}

pub struct ResidentPhonon {
    install: ResidentInstall,
    single: PhononRunner,
    start: ResidentStart,
    present: bool,
    state: Mutex<ResidentState>,
}

fn helper_name() -> &'static str {
    if cfg!(windows) {
        "kou-phonon.exe"
    } else {
        "kou-phonon"
    }
}

fn default_helper_path() -> Option<PathBuf> {
    let name = helper_name();
    if let Ok(executable) = std::env::current_exe()
        && let Some(dir) = executable.parent()
    {
        let bundled = dir.join(name);
        if bundled.exists() {
            return Some(bundled);
        }
    }
    if cfg!(debug_assertions) {
        let candidate = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("native")
            .join("phonon")
            .join("target")
            .join("release")
            .join(name);
        if candidate.exists() {
            return Some(candidate);
        }
    }
    None
}

fn default_install() -> ResidentInstall {
    Arc::new(|data_dir, target| {
        Box::pin(async move {
            let client = reqwest::Client::new();
            let sources = DownloadSources::default();
            ensure_phonon_installed(&data_dir, &target, &client, &sources).await
        })
    })
}

fn default_single() -> PhononRunner {
    Arc::new(|request| Box::pin(async move { run_phonon(&request).await }))
}

fn default_start() -> ResidentStart {
    let helper = default_helper_path();
    Arc::new(move |args: &[String]| {
        let path = helper
            .clone()
            .ok_or_else(|| "local voice helper is not installed".to_owned())?;
        let process = PhononProcess::spawn(&path, args)?;
        Ok(Arc::new(process) as Arc<dyn PhononWorker>)
    })
}

fn lock_state(state: &Mutex<ResidentState>) -> std::sync::MutexGuard<'_, ResidentState> {
    state
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl ResidentPhonon {
    pub fn new(deps: ResidentDeps) -> Self {
        let helper_present = default_helper_path().is_some();
        let present = deps.start.is_some() || helper_present;
        Self {
            install: deps.install.unwrap_or_else(default_install),
            single: deps.single.unwrap_or_else(default_single),
            start: deps.start.unwrap_or_else(default_start),
            present,
            state: Mutex::new(ResidentState {
                active: None,
                holds: 0,
                busy: 0,
                retry_at: None,
                generation: 0,
            }),
        }
    }

    pub fn hold(self: &Arc<Self>) -> impl Fn() + Send + Sync + 'static {
        if let Ok(mut state) = self.state.lock() {
            state.holds += 1;
            state.generation = state.generation.wrapping_add(1);
        }
        let resident = Arc::clone(self);
        let released = AtomicBool::new(false);
        move || {
            if released.swap(true, Ordering::SeqCst) {
                return;
            }
            let to_close = {
                let mut state = lock_state(&resident.state);
                state.holds = state.holds.saturating_sub(1);
                if state.holds == 0 && state.busy == 0 {
                    state.generation = state.generation.wrapping_add(1);
                    state.active.take()
                } else {
                    None
                }
            };
            if let Some(active) = to_close {
                active.close();
            }
        }
    }

    fn schedule_expiry(self: &Arc<Self>) {
        let generation = {
            let mut state = lock_state(&self.state);
            if state.holds > 0 || state.busy > 0 || state.active.is_none() {
                return;
            }
            state.generation = state.generation.wrapping_add(1);
            state.generation
        };
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let resident = Arc::clone(self);
        handle.spawn(async move {
            tokio::time::sleep(Duration::from_millis(IDLE_MS)).await;
            let to_close = {
                let mut state = lock_state(&resident.state);
                if state.generation == generation && state.holds == 0 && state.busy == 0 {
                    state.generation = state.generation.wrapping_add(1);
                    state.active.take()
                } else {
                    None
                }
            };
            if let Some(active) = to_close {
                active.close();
            }
        });
    }

    pub async fn warm(
        self: &Arc<Self>,
        data_dir: &Path,
        target: &PhononTarget,
        speed: f64,
    ) -> Result<(), String> {
        (self.install)(
            data_dir.to_path_buf(),
            PhononTarget {
                language: target.language.clone(),
                voice: target.voice.clone(),
            },
        )
        .await?;
        let worker = self.worker(data_dir, target, speed)?;
        self.schedule_expiry();
        if let Some(worker) = worker {
            self.started(&worker).await;
        }
        Ok(())
    }

    fn worker(
        &self,
        data_dir: &Path,
        target: &PhononTarget,
        speed: f64,
    ) -> Result<Option<Arc<dyn PhononWorker>>, String> {
        {
            let state = lock_state(&self.state);
            if !self.present || state.retry_at.is_some_and(|at| Instant::now() < at) {
                return Ok(None);
            }
        }
        let language = target.language.trim();
        let voice = target.voice.trim();
        let model = model_dir(data_dir, language)?;
        let voice_path = if voice.is_empty() {
            String::new()
        } else {
            voice_file_path(data_dir, language, voice)?
                .to_string_lossy()
                .into_owned()
        };
        let args = vec![
            model.to_string_lossy().into_owned(),
            language.to_owned(),
            voice_path,
            phonon_duration_delta(speed),
        ];
        let key = serde_json::to_string(&args).unwrap_or_default();
        let mut state = lock_state(&self.state);
        let needs_new = match state.active.as_ref() {
            Some(active) => active.key != key || active.worker.is_closed(),
            None => true,
        };
        if !needs_new {
            return Ok(state.active.as_ref().map(|active| active.worker.clone()));
        }
        let previous = state.active.take();
        let started = (self.start)(&args);
        match started {
            Ok(worker) => {
                if let Some(previous) = previous {
                    previous.retire();
                }
                state.active = Some(ActiveWorker {
                    key,
                    worker: worker.clone(),
                });
                Ok(Some(worker))
            }
            Err(error) => {
                state.active = previous;
                Err(error)
            }
        }
    }

    async fn started(&self, worker: &Arc<dyn PhononWorker>) -> bool {
        match worker.wait_ready().await {
            Ok(()) => true,
            Err(error) => {
                let mut state = lock_state(&self.state);
                state.retry_at = Some(Instant::now() + Duration::from_millis(START_RETRY_MS));
                drop(state);
                crate::log_warn!("[voice] resident voice could not start: {error}");
                false
            }
        }
    }

    async fn run_inner(&self, request: PhononRequest) -> Result<PhononOutcome, String> {
        let target = PhononTarget {
            language: request.language.clone(),
            voice: request.voice.clone(),
        };
        (self.install)(request.data_dir.clone(), target.clone()).await?;
        for attempt in 1..=2 {
            let worker = self.worker(&request.data_dir, &target, request.speed)?;
            let Some(worker) = worker else {
                break;
            };
            match worker.synthesize(&request.text, &request.output).await {
                Ok(()) => {
                    let voice = if request.voice.is_empty() {
                        "default".to_owned()
                    } else {
                        request.voice.clone()
                    };
                    return Ok(PhononOutcome { voice });
                }
                Err(error) => {
                    if !self.started(&worker).await {
                        break;
                    }
                    crate::log_warn!(
                        "[voice] resident voice failed, attempt {attempt}, {} chars: {error}",
                        request.text.encode_utf16().count()
                    );
                }
            }
        }
        let single = Arc::clone(&self.single);
        single(request).await
    }

    /// A sentence that kills or hangs the worker gets a fresh one, then its own process.
    pub async fn run(self: &Arc<Self>, request: PhononRequest) -> Result<PhononOutcome, String> {
        {
            let mut state = lock_state(&self.state);
            state.busy += 1;
            state.generation = state.generation.wrapping_add(1);
        }
        let result = self.run_inner(request).await;
        {
            let mut state = lock_state(&self.state);
            state.busy = state.busy.saturating_sub(1);
        }
        self.schedule_expiry();
        result
    }

    /// For audio nobody is waiting to hear: it never makes a call wait.
    pub async fn run_aside(
        self: &Arc<Self>,
        request: PhononRequest,
    ) -> Result<PhononOutcome, String> {
        let held = lock_state(&self.state).holds > 0;
        if held || request.text.encode_utf16().count() > SHORT_TEXT_UNITS {
            let single = Arc::clone(&self.single);
            single(request).await
        } else {
            self.run(request).await
        }
    }

    pub fn runner(self: &Arc<Self>) -> PhononRunner {
        let resident = Arc::clone(self);
        Arc::new(move |request| {
            let resident = Arc::clone(&resident);
            Box::pin(async move { resident.run(request).await })
        })
    }
}

static RESIDENT: OnceLock<Arc<ResidentPhonon>> = OnceLock::new();

/// One resident local voice shared by calls, the speak tool and the voice test.
pub fn resident_phonon() -> Arc<ResidentPhonon> {
    RESIDENT
        .get_or_init(|| Arc::new(ResidentPhonon::new(ResidentDeps::default())))
        .clone()
}
