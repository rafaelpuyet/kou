//! First-run setup routes plus the live service implementation wired by the server binary.
use std::path::PathBuf;
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use futures_util::future::BoxFuture;
use kou_protocol::{
    DownloadId, DownloadState, PushEvent, SessionsChangedEvent, SetupDownload, SetupFinishRequest,
    SetupMessageRequest, SetupModelChoice, SetupStep,
};

use super::http;
use super::live::{LiveServices, services_for};
use super::router::{GatewayState, is_authorized};
use crate::config::load_config;
use crate::config::model_profiles::{DEFAULT_MODEL_PROFILE_ID, model_ref_for};
use crate::llm::messages::{ChatMessage, ModelRequest};
use crate::llm::providers::{installation_catalog, resolve};
use crate::llm::relay_session::with_provider_session_key;
use crate::llm::stream::{HttpTransport, stream_chat};
use crate::session::SessionStore;
use crate::setup::{
    SetupAgent, SetupAgentError, SetupDownloads, SetupError, SetupGenerationRequest,
    SetupGenerationResult, SetupModels, SetupService,
};

pub struct LiveSetupAgent {
    data_dir: PathBuf,
    cwd: PathBuf,
}

impl SetupAgent for LiveSetupAgent {
    fn generate<'a>(
        &'a self,
        request: SetupGenerationRequest,
    ) -> BoxFuture<'a, Result<SetupGenerationResult, SetupAgentError>> {
        Box::pin(async move {
            let config =
                load_config(&self.cwd).map_err(|error| SetupAgentError::new(error.to_string()))?;
            let profile = config
                .model_profiles
                .get(DEFAULT_MODEL_PROFILE_ID)
                .ok_or_else(|| {
                    SetupAgentError::new("no model is configured for profile 'default'")
                })?;
            let model = model_ref_for(&profile.primary);
            if model.is_empty() {
                return Err(SetupAgentError::new(
                    "no model is configured for profile 'default'",
                ));
            }
            let catalog = installation_catalog(&self.cwd);
            let provider = resolve(&model, &catalog, |name| std::env::var(name).ok(), None)
                .map_err(|error| SetupAgentError::new(error.to_string()))?;
            let mut messages = Vec::with_capacity(request.messages.len() + 1);
            if !request.system.trim().is_empty() {
                messages.push(ChatMessage::system(request.system));
            }
            messages.extend(request.messages);
            let mut model_request = ModelRequest::new(provider.model_id.clone(), messages);
            model_request.tools = Some(request.tools);
            let transport = HttpTransport::shared().counting_in(&self.data_dir);
            let call = stream_chat(&transport, &provider, &model_request, |_| {});
            let outcome = with_provider_session_key("setup", call)
                .await
                .map_err(|error| SetupAgentError::new(error.message))?;
            Ok(SetupGenerationResult {
                text: outcome.text,
                tool_calls: outcome.tool_calls,
            })
        })
    }
}

pub struct ConfigSetupModels {
    cwd: PathBuf,
}

impl SetupModels for ConfigSetupModels {
    fn chosen_model(&self) -> Option<SetupModelChoice> {
        let config = load_config(&self.cwd).ok()?;
        let profile = config.model_profiles.get(DEFAULT_MODEL_PROFILE_ID)?;
        let provider = profile.primary.provider.trim();
        let model = profile.primary.model.trim();
        if provider.is_empty() || model.is_empty() {
            return None;
        }
        Some(SetupModelChoice {
            provider: provider.to_owned(),
            model: model.to_owned(),
        })
    }
}

fn voice_download_state(state: crate::voice::provisioning_types::LocalModelState) -> DownloadState {
    match state {
        crate::voice::provisioning_types::LocalModelState::Idle => DownloadState::Idle,
        crate::voice::provisioning_types::LocalModelState::Downloading => {
            DownloadState::Downloading
        }
        crate::voice::provisioning_types::LocalModelState::Ready => DownloadState::Ready,
        crate::voice::provisioning_types::LocalModelState::Error => DownloadState::Error,
    }
}

fn memory_download_state(state: crate::memory::search::LocalModelState) -> DownloadState {
    match state {
        crate::memory::search::LocalModelState::Idle => DownloadState::Idle,
        crate::memory::search::LocalModelState::Downloading => DownloadState::Downloading,
        crate::memory::search::LocalModelState::Ready => DownloadState::Ready,
        crate::memory::search::LocalModelState::Error => DownloadState::Error,
    }
}

pub struct LiveSetupDownloads {
    services: Arc<LiveServices>,
}

impl SetupDownloads for LiveSetupDownloads {
    fn downloads(&self) -> Vec<SetupDownload> {
        let voice = self.services.voice.snapshot();
        let memory = self.services.memory.snapshot();
        vec![
            SetupDownload {
                id: DownloadId::Tts,
                state: voice_download_state(voice.tts.state),
                progress: voice.tts.progress,
                model: voice.tts.model,
                queued: voice.tts.queued,
                error: voice.tts.error,
            },
            SetupDownload {
                id: DownloadId::Stt,
                state: voice_download_state(voice.stt.state),
                progress: voice.stt.progress,
                model: voice.stt.model,
                queued: voice.stt.queued,
                error: voice.stt.error,
            },
            SetupDownload {
                id: DownloadId::Embedder,
                state: memory_download_state(memory.embedder.state),
                progress: memory.embedder.progress,
                model: Some(memory.embedder.model),
                queued: memory.embedder.queued,
                error: memory.embedder.error,
            },
            SetupDownload {
                id: DownloadId::Reranker,
                state: memory_download_state(memory.reranker.state),
                progress: memory.reranker.progress,
                model: Some(memory.reranker.model),
                queued: memory.reranker.queued,
                error: memory.reranker.error,
            },
        ]
    }
}

pub fn build_setup_service(
    data_dir: PathBuf,
    cwd: PathBuf,
    sessions: Arc<SessionStore>,
) -> Arc<SetupService> {
    let services = services_for(&data_dir, &cwd);
    let agent = LiveSetupAgent {
        data_dir: data_dir.clone(),
        cwd: cwd.clone(),
    };
    Arc::new(SetupService::new(
        data_dir,
        sessions,
        Arc::new(agent),
        Arc::new(ConfigSetupModels { cwd }),
        Arc::new(LiveSetupDownloads { services }),
    ))
}

fn setup_error(message: impl Into<String>) -> Response {
    http::error(StatusCode::INTERNAL_SERVER_ERROR, message)
}

pub async fn get(State(state): State<Arc<GatewayState>>, headers: HeaderMap) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(setup) = &state.setup else {
        return http::unavailable(Some("setup"));
    };
    match setup.state() {
        Ok(state) => http::json(StatusCode::OK, state),
        Err(error) => setup_error(error.to_string()),
    }
}

fn agent_error(error: SetupError) -> Response {
    let message = error.to_string();
    let lower = message.to_lowercase();
    let (code, retryable) = if lower.contains("timed out") {
        ("timeout", true)
    } else if lower.contains("no model")
        || lower.contains("credential")
        || lower.contains("unauthorized")
        || lower.contains("not configured")
    {
        ("model", false)
    } else if lower.contains("network") || lower.contains("reach") {
        ("network", true)
    } else {
        ("unknown", false)
    };
    let actions: Vec<&str> = if retryable {
        vec!["retry", "model"]
    } else {
        vec!["model"]
    };
    http::json(
        StatusCode::BAD_GATEWAY,
        serde_json::json!({
            "error": message,
            "code": code,
            "retryable": retryable,
            "actions": actions,
        }),
    )
}

pub async fn message(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(setup) = &state.setup else {
        return http::unavailable(Some("setup"));
    };
    let request: SetupMessageRequest = match http::parse_body(&body, false) {
        Ok(request) => request,
        Err(response) => return response,
    };
    if !request.is_valid() {
        return http::error(StatusCode::BAD_REQUEST, "invalid_request");
    }
    match setup.state() {
        Ok(current) if current.step != SetupStep::Sessions => {
            return http::error(StatusCode::CONFLICT, "not_ready");
        }
        Ok(_) => {}
        Err(error) => return setup_error(error.to_string()),
    }
    match setup.message(&request.text).await {
        Ok(()) => match setup.state() {
            Ok(next) => http::json(StatusCode::OK, next),
            Err(error) => setup_error(error.to_string()),
        },
        Err(SetupError::Busy) => http::error(StatusCode::CONFLICT, "busy"),
        Err(SetupError::NotReady) => http::error(StatusCode::CONFLICT, "not_ready"),
        Err(SetupError::InvalidMessage) => http::error(StatusCode::BAD_REQUEST, "invalid_request"),
        Err(error) => agent_error(error),
    }
}

pub async fn finish(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(setup) = &state.setup else {
        return http::unavailable(Some("setup"));
    };
    let request: SetupFinishRequest = match http::parse_body(&body, true) {
        Ok(request) => request,
        Err(response) => return response,
    };
    match setup.finish(request) {
        Ok(response) => {
            if let Some(events) = &state.events {
                let _ = events.append_new(PushEvent::SessionsChanged(SessionsChangedEvent {
                    id: 0,
                    at: chrono::Utc::now().timestamp_millis(),
                    session_id: None,
                }));
            }
            http::json(StatusCode::OK, response)
        }
        Err(SetupError::InvalidSessions) => http::error(StatusCode::BAD_REQUEST, "invalid_request"),
        Err(error) => setup_error(error.to_string()),
    }
}
