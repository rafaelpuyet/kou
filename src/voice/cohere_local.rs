use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, RwLock};

use crate::voice::asr_local::{AsrPipeline, ProgressCallback};
use crate::voice::cohere_release::model_spec;
use crate::voice::cohere_runtime::{ensure_files, pick_runtime};
use crate::voice::download::{DownloadSources, provisioning_client};

pub use crate::voice::cohere_release::{
    COHERE_BIG_MODEL, COHERE_LOCAL_MODELS, COHERE_NANO_MODEL, CohereLocalModel, RuntimeRelease,
    RuntimeVariant, cohere_server_args, is_cohere_local_model, lists_vulkan_device,
    runtime_release,
};
pub use crate::voice::cohere_server::{
    CohereHold, CohereServer, CohereServerConfig, CohereServerDeps, HealthProbe, ReqwestProbe,
    SidecarProcess, SidecarSpawner, TokioSpawner,
};
pub use crate::voice::cohere_transcribe::{
    CohereRequestOpts, HttpPost, HttpReply, HttpTransport, ReqwestTransport,
    transcribe_cohere_samples,
};

type ServerSlot = Mutex<Option<(PathBuf, Arc<CohereServer>)>>;

static VOICE_DATA_DIR: RwLock<Option<PathBuf>> = RwLock::new(None);
static SERVER: OnceLock<ServerSlot> = OnceLock::new();

pub fn configure_voice_data_dir(data_dir: &Path) {
    if let Ok(mut guard) = VOICE_DATA_DIR.write() {
        *guard = Some(data_dir.to_path_buf());
    }
}

pub fn voice_data_dir() -> PathBuf {
    VOICE_DATA_DIR
        .read()
        .ok()
        .and_then(|guard| guard.clone())
        .unwrap_or_else(|| std::env::temp_dir().join("kou"))
}

fn server_slot() -> &'static ServerSlot {
    SERVER.get_or_init(|| Mutex::new(None))
}

fn server_for(data_dir: &Path) -> Arc<CohereServer> {
    let mut guard = server_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let recreate = match guard.as_ref() {
        Some((dir, _)) => dir != data_dir,
        None => true,
    };
    if recreate {
        let config = CohereServerConfig {
            pick_variant: true,
            ..CohereServerConfig::new(data_dir)
        };
        let server = Arc::new(CohereServer::new(config, None));
        *guard = Some((data_dir.to_path_buf(), server));
    }
    guard
        .as_ref()
        .map(|(_, server)| server.clone())
        .expect("server was just created")
}

pub fn hold_cohere_server() -> CohereHold {
    let data_dir = voice_data_dir();
    server_for(&data_dir).hold()
}

struct CoherePipeline {
    model: String,
    server: Arc<CohereServer>,
}

impl AsrPipeline for CoherePipeline {
    fn transcribe<'a>(
        &'a self,
        samples: &'a [f32],
        language: Option<&'a str>,
        signal: Option<&'a crate::voice::abort::AbortSignal>,
    ) -> crate::voice::cohere_transcribe::BoxFuture<'a, Result<Vec<String>, String>> {
        Box::pin(async move {
            if let Some(signal) = signal {
                signal.throw_if_aborted()?;
            }
            let base_url = self.server.ensure_server(&self.model).await?;
            let transport = ReqwestTransport::new(reqwest::Client::new());
            let opts = CohereRequestOpts {
                base_url: &base_url,
                model: &self.model,
                transport: &transport,
            };
            let text = transcribe_cohere_samples(samples, language, &opts).await?;
            if let Some(signal) = signal {
                signal.throw_if_aborted()?;
            }
            Ok(vec![text])
        })
    }
}

/// Downloads the local model and warms the local transcription server.
pub async fn load_cohere_asr(
    model: &str,
    on_progress: Option<ProgressCallback>,
) -> Result<Arc<dyn AsrPipeline>, String> {
    model_spec(model)?;
    let data_dir = voice_data_dir();
    let client = provisioning_client();
    let sources = DownloadSources::default();
    let callback = on_progress.as_ref().map(|callback| callback.as_ref());
    let variant = pick_runtime(&data_dir, model, &client, &sources).await;
    ensure_files(&data_dir, model, variant, &client, &sources, callback).await?;
    let server = server_for(&data_dir);
    server.ensure_server(model).await?;
    Ok(Arc::new(CoherePipeline {
        model: model.to_owned(),
        server,
    }))
}
