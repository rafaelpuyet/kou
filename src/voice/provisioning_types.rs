use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::voice::asr_local::ProgressCallback;
use crate::voice::cohere_transcribe::BoxFuture;
use crate::voice::phonon_runtime::PhononTarget;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LocalModelState {
    Idle,
    Downloading,
    Ready,
    Error,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LocalModelStatus {
    pub state: LocalModelState,
    pub progress: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queued: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl LocalModelStatus {
    pub(crate) fn idle(model: &str) -> Self {
        Self {
            state: LocalModelState::Idle,
            progress: None,
            queued: None,
            model: Some(model.to_owned()),
            error: None,
        }
    }

    pub(crate) fn downloading(progress: Option<f64>, model: &str, queued: bool) -> Self {
        Self {
            state: LocalModelState::Downloading,
            progress,
            queued: queued.then_some(true),
            model: Some(model.to_owned()),
            error: None,
        }
    }

    pub(crate) fn ready(progress: Option<f64>, model: &str) -> Self {
        Self {
            state: LocalModelState::Ready,
            progress,
            queued: None,
            model: Some(model.to_owned()),
            error: None,
        }
    }

    pub(crate) fn error(model: &str, error: String) -> Self {
        Self {
            state: LocalModelState::Error,
            progress: None,
            queued: None,
            model: Some(model.to_owned()),
            error: Some(error),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VoiceModelsStatus {
    pub stt: LocalModelStatus,
    pub tts: LocalModelStatus,
}

pub type LoadSttFn =
    Arc<dyn Fn(String, ProgressCallback) -> BoxFuture<'static, Result<(), String>> + Send + Sync>;
pub type WarmTtsFn =
    Arc<dyn Fn(PhononTarget) -> BoxFuture<'static, Result<(), String>> + Send + Sync>;
pub type IsSttCachedFn = Arc<dyn Fn(String) -> bool + Send + Sync>;
pub type IsTtsCachedFn = Arc<dyn Fn(PhononTarget) -> bool + Send + Sync>;
pub type TtsTargetFn = Arc<dyn Fn() -> PhononTarget + Send + Sync>;

#[derive(Clone, Default)]
pub struct VoiceProvisionerDeps {
    pub load_stt: Option<LoadSttFn>,
    pub warm_tts: Option<WarmTtsFn>,
    pub is_stt_cached: Option<IsSttCachedFn>,
    pub is_tts_cached: Option<IsTtsCachedFn>,
    pub tts_target: Option<TtsTargetFn>,
}

#[derive(Debug, Clone, Default)]
pub struct StartOptions {
    pub stt_model: Option<String>,
    pub tts: Option<bool>,
}

#[derive(Debug, Clone, Default)]
pub struct EnsureSttOptions {
    pub select: Option<bool>,
    pub ordered: Option<bool>,
}

#[derive(Debug, Clone, Default)]
pub struct EnsureTtsOptions {
    pub ordered: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct VoicePrepareOptions {
    pub stt_model: Option<String>,
    pub tts: Option<bool>,
}
