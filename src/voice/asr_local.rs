use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use crate::voice::abort::AbortSignal;
use crate::voice::audio::decode_audio;
use crate::voice::cohere_local::{hold_cohere_server, load_cohere_asr};
use crate::voice::cohere_release::{COHERE_BIG_MODEL, COHERE_NANO_MODEL, is_cohere_local_model};
use crate::voice::cohere_transcribe::{BoxFuture, CohereRequestOpts, transcribe_cohere_samples};

pub const DEFAULT_STT_MODEL: &str = COHERE_NANO_MODEL;

/// Local model choices offered in the UI, with rough download sizes in MB.
pub const LOCAL_STT_MODELS: &[(&str, u32)] = &[(COHERE_NANO_MODEL, 500), (COHERE_BIG_MODEL, 2200)];

const MODEL_TTL: Duration = Duration::from_secs(60);

pub type ProgressCallback = Arc<dyn Fn(f64) + Send + Sync>;

pub trait AsrPipeline: Send + Sync {
    fn transcribe<'a>(
        &'a self,
        samples: &'a [f32],
        language: Option<&'a str>,
        signal: Option<&'a AbortSignal>,
    ) -> BoxFuture<'a, Result<Vec<String>, String>>;
}

pub type AsrLoader = Arc<
    dyn Fn(
            String,
            u32,
            Option<ProgressCallback>,
        ) -> BoxFuture<'static, Result<Arc<dyn AsrPipeline>, String>>
        + Send
        + Sync,
>;

/// Older settings may still name a removed local model; they use the default.
pub fn resolve_local_stt_model(model: Option<&str>) -> String {
    let trimmed = model.unwrap_or("").trim();
    if is_cohere_local_model(trimmed) {
        trimmed.to_owned()
    } else {
        DEFAULT_STT_MODEL.to_owned()
    }
}

/// Below four seconds the model confuses languages and may answer in another script.
const DETECTABLE_SAMPLES: usize = 4 * 16_000;

pub async fn transcribe_local_bytes(
    audio: &[u8],
    language: Option<&str>,
    likely_language: Option<&str>,
    request: &CohereRequestOpts<'_>,
) -> Result<String, String> {
    let samples = decode_audio(audio)?;
    if samples.is_empty() {
        return Err("empty audio: nothing to transcribe".to_owned());
    }
    let explicit = language
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    let inferred = if samples.len() < DETECTABLE_SAMPLES {
        likely_language
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    } else {
        None
    };
    let selected = explicit.or(inferred);
    let text = transcribe_cohere_samples(&samples, selected.as_deref(), request).await?;
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err("local STT returned empty text".to_owned());
    }
    Ok(trimmed.to_owned())
}

fn size_hint_for(model: &str) -> u32 {
    LOCAL_STT_MODELS
        .iter()
        .find(|(id, _)| *id == model)
        .map(|(_, size)| *size)
        .unwrap_or(0)
}

pub async fn load_asr(
    model: &str,
    _size_hint_mb: u32,
    on_progress: Option<ProgressCallback>,
) -> Result<Arc<dyn AsrPipeline>, String> {
    load_cohere_asr(&resolve_local_stt_model(Some(model)), on_progress).await
}

pub fn default_asr_loader() -> AsrLoader {
    Arc::new(|model, size_hint, on_progress| {
        Box::pin(async move { load_asr(&model, size_hint, on_progress).await })
    })
}

struct SlotState {
    pipeline: Option<Arc<dyn AsrPipeline>>,
    holds: usize,
    generation: u64,
}

type Slot = Arc<Mutex<SlotState>>;

static SLOTS: OnceLock<Mutex<HashMap<String, Slot>>> = OnceLock::new();
static LOAD_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();

fn slots() -> &'static Mutex<HashMap<String, Slot>> {
    SLOTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn load_lock() -> &'static tokio::sync::Mutex<()> {
    LOAD_LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

fn slot_for(model: &str) -> Slot {
    let mut map = slots()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    map.entry(model.to_owned())
        .or_insert_with(|| {
            Arc::new(Mutex::new(SlotState {
                pipeline: None,
                holds: 0,
                generation: 0,
            }))
        })
        .clone()
}

fn schedule_expiry(slot: Slot, generation: u64) {
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    handle.spawn(async move {
        tokio::time::sleep(MODEL_TTL).await;
        let Ok(mut state) = slot.lock() else {
            return;
        };
        if state.generation == generation && state.holds == 0 {
            state.pipeline = None;
            state.generation = state.generation.wrapping_add(1);
        }
    });
}

/// Test-only: evicts all cached local transcription pipelines.
pub fn clear_asr_slots() {
    let drained: Vec<Slot> = {
        let mut map = slots()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let values = map.values().cloned().collect();
        map.clear();
        values
    };
    for slot in drained {
        let mut state = slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        state.pipeline = None;
        state.generation = state.generation.wrapping_add(1);
    }
}

pub async fn asr_for(
    model: &str,
    load: &AsrLoader,
    on_progress: Option<ProgressCallback>,
) -> Result<Arc<dyn AsrPipeline>, String> {
    let _guard = load_lock().lock().await;
    let slot = slot_for(model);
    {
        let mut state = slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(pipeline) = state.pipeline.clone() {
            state.generation = state.generation.wrapping_add(1);
            let generation = state.generation;
            let held = state.holds > 0;
            drop(state);
            if !held {
                schedule_expiry(slot.clone(), generation);
            }
            return Ok(pipeline);
        }
    }
    let pipeline = load(model.to_owned(), size_hint_for(model), on_progress).await?;
    let mut state = slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    state.pipeline = Some(pipeline.clone());
    state.generation = state.generation.wrapping_add(1);
    let generation = state.generation;
    let held = state.holds > 0;
    drop(state);
    if !held {
        schedule_expiry(slot.clone(), generation);
    }
    Ok(pipeline)
}

/// Loads a local model into the shared slot (downloads it if missing).
pub async fn warm_asr(
    model: &str,
    load: Option<AsrLoader>,
    on_progress: Option<ProgressCallback>,
) -> Result<(), String> {
    let resolved = resolve_local_stt_model(Some(model));
    let loader = load.unwrap_or_else(default_asr_loader);
    asr_for(&resolved, &loader, on_progress).await?;
    Ok(())
}

/// Keeps the local model loaded until the returned release is called.
pub fn hold_asr(model: &str) -> impl Fn() + Send + Sync + 'static {
    let resolved = resolve_local_stt_model(Some(model));
    let slot = slot_for(&resolved);
    {
        let mut state = slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        state.holds += 1;
        state.generation = state.generation.wrapping_add(1);
    }
    let server_hold = Arc::new(Mutex::new(Some(hold_cohere_server())));
    let released = Arc::new(AtomicBool::new(false));
    move || {
        if released.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Ok(mut hold) = server_hold.lock() {
            hold.take();
        }
        let mut state = slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        state.holds = state.holds.saturating_sub(1);
        if state.holds == 0 && state.pipeline.is_some() {
            state.generation = state.generation.wrapping_add(1);
            let generation = state.generation;
            drop(state);
            schedule_expiry(slot.clone(), generation);
        }
    }
}
