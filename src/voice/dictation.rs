use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::voice::abort::AbortSignal;
use crate::voice::cohere_transcribe::BoxFuture;
use crate::voice::desktop_input::{DesktopInput, SystemDesktopInput};
pub use crate::voice::dictation_protocol::{
    DictationFocusRequest, DictationTranscribeOptions, DictationTranscribeRequest,
    DictationTranscribeResult, DictationTypeOptions, DictationTypeRequest, DictationTypeResult,
    decode_audio_base64, focus_result_json,
};
use crate::voice::transcribe_core::{
    SttProvider, TranscribeOpts, TranscribeResult, TranscribeRuntimeSettings, transcribe_audio,
};

/// Normalizes dictated text before typing it into the focused field.
pub fn clean_dictation_text(text: &str) -> String {
    let mut flattened = String::with_capacity(text.len());
    let mut in_break = false;
    for character in text.chars() {
        if matches!(character, '\r' | '\n' | '\t') {
            if !in_break {
                flattened.push(' ');
                in_break = true;
            }
        } else {
            flattened.push(character);
            in_break = false;
        }
    }
    let mut without_controls = String::with_capacity(flattened.len());
    for character in flattened.chars() {
        let code = character as u32;
        if code > 0x1f && code != 0x7f {
            without_controls.push(character);
        }
    }
    let mut collapsed = String::with_capacity(without_controls.len());
    let mut in_space = false;
    for character in without_controls.chars() {
        if character.is_whitespace() {
            if !in_space {
                collapsed.push(' ');
            }
            in_space = true;
        } else {
            collapsed.push(character);
            in_space = false;
        }
    }
    collapsed.trim().to_owned()
}

pub type DictationTranscribeFn = Arc<
    dyn Fn(Vec<u8>, TranscribeOpts) -> BoxFuture<'static, Result<TranscribeResult, String>>
        + Send
        + Sync,
>;

#[derive(Clone)]
pub struct DictationDeps {
    pub stt_runtime: Arc<dyn Fn() -> TranscribeRuntimeSettings + Send + Sync>,
    pub transcribe: Option<DictationTranscribeFn>,
    pub desktop: Option<Arc<dyn DesktopInput>>,
    pub insert_limit_ms: Option<u64>,
    pub on_prepare: Option<Arc<dyn Fn() + Send + Sync>>,
    pub on_release: Option<Arc<dyn Fn() + Send + Sync>>,
}

impl DictationDeps {
    pub fn new(stt_runtime: Arc<dyn Fn() -> TranscribeRuntimeSettings + Send + Sync>) -> Self {
        Self {
            stt_runtime,
            transcribe: None,
            desktop: None,
            insert_limit_ms: None,
            on_prepare: None,
            on_release: None,
        }
    }
}

struct PreviewStats {
    heard: u64,
    failed: u64,
    slowest_ms: u128,
    last_error: String,
}

const DEFAULT_INSERT_LIMIT_MS: u64 = 10_000;

pub struct DictationHandlers {
    stt_runtime: Arc<dyn Fn() -> TranscribeRuntimeSettings + Send + Sync>,
    transcribe_fn: DictationTranscribeFn,
    desktop: Arc<dyn DesktopInput>,
    insert_limit_ms: u64,
    on_prepare: Option<Arc<dyn Fn() + Send + Sync>>,
    on_release: Option<Arc<dyn Fn() + Send + Sync>>,
    previews: Mutex<PreviewStats>,
}

impl DictationHandlers {
    pub fn new(deps: DictationDeps) -> Self {
        let transcribe_fn: DictationTranscribeFn = deps.transcribe.unwrap_or_else(|| {
            Arc::new(|audio, opts| Box::pin(async move { transcribe_audio(&audio, &opts).await }))
        });
        Self {
            stt_runtime: deps.stt_runtime,
            transcribe_fn,
            desktop: deps
                .desktop
                .unwrap_or_else(|| Arc::new(SystemDesktopInput::new())),
            insert_limit_ms: deps.insert_limit_ms.unwrap_or(DEFAULT_INSERT_LIMIT_MS),
            on_prepare: deps.on_prepare,
            on_release: deps.on_release,
            previews: Mutex::new(PreviewStats {
                heard: 0,
                failed: 0,
                slowest_ms: 0,
                last_error: String::new(),
            }),
        }
    }

    pub fn prepare(&self) -> Value {
        if let Some(prepare) = &self.on_prepare {
            prepare();
        }
        json!({"ok": true})
    }

    pub fn release(&self) -> Value {
        if let Ok(mut previews) = self.previews.lock() {
            *previews = PreviewStats {
                heard: 0,
                failed: 0,
                slowest_ms: 0,
                last_error: String::new(),
            };
        }
        if let Some(release) = &self.on_release {
            release();
        }
        json!({"ok": true})
    }

    fn record_failure(
        &self,
        preview: bool,
        signal: Option<&AbortSignal>,
        message: &str,
    ) -> DictationTranscribeResult {
        if preview
            && !signal.is_some_and(AbortSignal::is_aborted)
            && message != "no speech was recognized"
            && let Ok(mut stats) = self.previews.lock()
        {
            stats.failed += 1;
            stats.last_error = message.to_owned();
        }
        DictationTranscribeResult::Failed {
            error: message.to_owned(),
        }
    }

    async fn transcribe_inner(
        &self,
        audio: Vec<u8>,
        filename: &str,
        options: &DictationTranscribeOptions,
    ) -> DictationTranscribeResult {
        let preview = options.preview;
        let runtime = (self.stt_runtime)();
        if preview && runtime.provider != Some(SttProvider::Local) {
            return self.record_failure(
                preview,
                options.signal.as_ref(),
                "live preview needs the local model",
            );
        }
        let mut opts = TranscribeOpts::from(&runtime);
        opts.filename = Some(filename.to_owned());
        if preview {
            opts.fallback = Some(false);
        }
        opts.signal = options.signal.clone();
        match (self.transcribe_fn)(audio, opts).await {
            Ok(TranscribeResult::Ok { text, .. }) => {
                let clean = clean_dictation_text(&text);
                if preview && let Ok(mut stats) = self.previews.lock() {
                    stats.heard += 1;
                }
                if clean.is_empty() {
                    self.record_failure(
                        preview,
                        options.signal.as_ref(),
                        "no speech was recognized",
                    )
                } else {
                    DictationTranscribeResult::Ok { text: clean }
                }
            }
            Ok(TranscribeResult::Degraded { message, .. }) => {
                self.record_failure(preview, options.signal.as_ref(), &message)
            }
            Err(error) => self.record_failure(preview, options.signal.as_ref(), &error),
        }
    }

    pub async fn transcribe(
        &self,
        audio: Vec<u8>,
        filename: &str,
        options: DictationTranscribeOptions,
    ) -> DictationTranscribeResult {
        let started = Instant::now();
        let result = self.transcribe_inner(audio, filename, &options).await;
        if options.preview
            && let Ok(mut stats) = self.previews.lock()
        {
            stats.slowest_ms = stats.slowest_ms.max(started.elapsed().as_millis());
        }
        result
    }

    pub fn foreground(&self) -> Option<u64> {
        if !self.desktop.is_available() {
            return None;
        }
        self.desktop.foreground_window()
    }

    pub async fn focus(&self, window: u64) -> bool {
        if !self.desktop.is_available() {
            return false;
        }
        self.desktop.focus_window(window).await
    }

    pub async fn type_text(&self, raw: &str, options: DictationTypeOptions) -> DictationTypeResult {
        if !self.desktop.is_available() {
            return DictationTypeResult::Failed {
                error: "desktop input is not available on this instance".to_owned(),
            };
        }
        let limit = Duration::from_millis(self.insert_limit_ms);
        let external = options.signal.clone();
        let work = async {
            if let Some(signal) = &external {
                signal.throw_if_aborted()?;
            }
            let text = clean_dictation_text(raw);
            if text.is_empty() {
                return Err("no speech was recognized".to_owned());
            }
            if let Some(window) = options.window
                && !self.desktop.focus_window(window).await
            {
                return Err("could not focus the target window".to_owned());
            }
            let inserted = if options.continuation {
                format!(" {text}")
            } else {
                text.clone()
            };
            let target = options.window.or_else(|| self.desktop.foreground_window());
            let Some(target) = target else {
                return Err("there is no window in front to paste into".to_owned());
            };
            if let Some(signal) = &external {
                signal.throw_if_aborted()?;
            }
            self.desktop
                .paste_text(target, &inserted, external.as_ref())
                .await?;
            Ok::<String, String>(text)
        };
        match tokio::time::timeout(limit, work).await {
            Ok(Ok(text)) => DictationTypeResult::Ok { text },
            Ok(Err(error)) => DictationTypeResult::Failed { error },
            Err(_) => DictationTypeResult::Failed {
                error: "inserting the text took too long".to_owned(),
            },
        }
    }
}

pub fn create_dictation_handlers(deps: DictationDeps) -> DictationHandlers {
    DictationHandlers::new(deps)
}
