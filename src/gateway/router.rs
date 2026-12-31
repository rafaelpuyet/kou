//! The route table. Public routes answer before authentication, exactly as the deployed
//! clients expect; everything else needs a bearer token and answers 401 without one.
use std::path::PathBuf;
use std::sync::Arc;

use axum::Router;
use axum::extract::{DefaultBodyLimit, Request, State};
use axum::http::{HeaderMap, StatusCode};
use axum::middleware::{self, Next};
use axum::response::Response;
use axum::routing::{any, delete, get, post, put};
use kou_protocol::{
    DeviceKeyResponse, DeviceListResponse, DeviceRevokeResponse, NotifyInfoResponse, PairRequest,
    PairResponse,
};

use super::auth::{DeviceToken, TicketStore};
use super::call::{CallPipeline, CallRegistry};
use super::core;
use super::devices::PairCode;
use super::event_store::EventStore;
use super::http;
use super::turn::TurnRunner;
use super::{
    admin, browser, call, chat, clients, compose, connectors, dictation, google, history,
    live_config, media, memory_routes, models, permissions, providers, push, read_state, recovery,
    routines, server, sessions, settings, setup, tasks, tunnel_routes, update_routes, vault,
    voice_routes,
};
use crate::integrations::GoogleService;
use crate::session::SessionStore;
use crate::setup::SetupService;

/// Everything a request may need from the running instance. The handlers whose work belongs
/// to the agent answer `not available` until those parts are wired.
pub struct GatewayState {
    pub version: String,
    pub min_android_version_code: i64,
    pub instance_id: String,
    pub instance_name: Option<String>,
    pub devices: Arc<dyn DeviceToken>,
    pub tickets: TicketStore,
    pub host_admin_token: Option<String>,
    pub pairing: Option<Arc<dyn Pairing>>,
    pub device_admin: Option<Arc<dyn DeviceAdmin>>,
    pub events: Option<Arc<EventStore>>,
    pub sessions: Option<Arc<SessionStore>>,
    /// The model profile ids the installation knows, for session assignment.
    pub model_profiles: Vec<String>,
    /// Runs chat turns; when absent the chat routes answer `channel has no agent`.
    pub turn_runner: Option<Arc<dyn TurnRunner>>,
    /// The installation's state directory; absent services answer as not available.
    pub data_dir: Option<PathBuf>,
    /// The working directory that holds `kou.config.json` and `providers.json`.
    pub cwd: Option<PathBuf>,
    /// The Google integration service, when configured on this instance.
    pub google: Option<Arc<GoogleService>>,
    /// The first-run setup service, when attached.
    pub setup: Option<Arc<SetupService>>,
    /// Turns call audio and client actions into call events.
    pub call_pipeline: Arc<dyn CallPipeline>,
    /// The open call, its resume window and `/call/status`.
    pub calls: Arc<CallRegistry>,
}

impl GatewayState {
    /// The push state shared with this instance: approvals, questions, notifications and turns.
    pub fn push_runtime(&self) -> Arc<push::PushRuntime> {
        self.calls.push_runtime()
    }
}

impl std::fmt::Debug for GatewayState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GatewayState")
            .field("version", &self.version)
            .field("instance_id", &self.instance_id)
            .finish_non_exhaustive()
    }
}

/// Pairing and notifications, backed by the push store once it is wired.
pub trait Pairing: Send + Sync {
    fn pair(&self, request: PairRequest) -> Result<PairResponse, PairError>;
    fn notify_info(&self) -> NotifyInfoResponse;
    fn notify_register(
        &self,
        token: Option<String>,
        key: Option<String>,
    ) -> Result<DeviceKeyResponse, PairError>;
    fn set_device_key(&self, _token: &str, _key: Option<&str>) -> Result<bool, PairError> {
        Err(PairError {
            status: StatusCode::NOT_FOUND,
            message: "not available on this instance".to_owned(),
            retry_after: None,
        })
    }
    fn check_pair_attempt(&self, _address: &str) -> Result<(), PairError> {
        Ok(())
    }
    fn current_pair_code(&self) -> Option<PairCode> {
        None
    }
    fn announce_pairing(&self) -> Option<PairCode> {
        None
    }
}

#[derive(Debug, Clone)]
pub struct PairError {
    pub status: StatusCode,
    pub message: String,
    pub retry_after: Option<i64>,
}

/// Device administration the desktop host performs with its admin token.
pub trait DeviceAdmin: Send + Sync {
    fn list(&self) -> DeviceListResponse;
    fn revoke(&self, id: Option<&str>) -> Result<DeviceRevokeResponse, PairError>;
}

pub type Shared = Arc<GatewayState>;

pub fn build_router(state: Shared) -> Router {
    let mut app = Router::new()
        .route("/health", get(core::health))
        .route("/pair", post(core::pair))
        .route(
            "/notify",
            get(core::notify_info).post(core::notify_register),
        )
        .route("/ticket", post(core::ticket))
        .route("/instance/name", post(core::instance_name))
        .route("/devices", get(core::devices))
        .route("/devices/revoke", post(core::revoke))
        .route("/pending", any(core::pending_route))
        .route("/message", post(chat::message))
        .route("/retry", post(chat::retry))
        .route("/history", get(history::history))
        .route("/settings", get(settings::get).post(settings::set))
        .route("/permissions", get(permissions::get).post(permissions::set))
        .route("/answer", post(push::answers::answer))
        .route("/answer/audio", post(push::answers::answer_audio))
        .route("/sessions", get(sessions::list).post(sessions::create))
        .route("/sessions/read", post(read_state::mark_read))
        .route("/sessions/rename", post(sessions::rename))
        .route("/sessions/profile", post(sessions::set_profile))
        .route("/sessions/delete", post(sessions::delete))
        .route("/sessions/deleted", get(sessions::deleted))
        .route("/sessions/restore", post(sessions::restore))
        .route("/sessions/purge", post(sessions::purge))
        .route("/routines", get(routines::list))
        .route("/routines/profile", post(routines::set_profile))
        .route(
            "/mcp",
            get(admin::mcp_list)
                .post(admin::mcp_add)
                .delete(admin::mcp_remove),
        )
        .route("/mcp/access", post(admin::mcp_access))
        .route("/mcp/reload", post(admin::mcp_reload))
        .route("/inventory", get(admin::inventory))
        .route("/usage", get(admin::usage))
        .route("/clients", get(clients::clients_list))
        .route("/clients/limits", get(clients::clients_limits))
        .route("/clients/{id}", put(clients::clients_change))
        .route("/models", get(models::models))
        .route("/providers", delete(models::delete_provider))
        .route(
            "/providers/custom-models",
            post(models::add_custom_model).delete(models::remove_custom_model),
        )
        .route(
            "/model-profiles",
            get(live_config::get_model_profiles).post(live_config::set_model_profiles),
        )
        .route(
            "/decision-model",
            get(live_config::get_decision_model).post(live_config::set_decision_model),
        )
        .route("/upload", post(media::upload))
        .route("/compose", post(compose::compose))
        .route("/media", get(media::media))
        .route("/view/media", get(media::view_media))
        .route("/todos", get(tasks::todos))
        .route("/setup", get(setup::get))
        .route("/setup/message", post(setup::message))
        .route("/setup/finish", post(setup::finish))
        .route(
            "/update",
            get(update_routes::update_get).post(update_routes::update_post),
        )
        .route("/computer/status", get(server::computer_status))
        .route(
            "/tunnel",
            get(tunnel_routes::tunnel_get).post(tunnel_routes::tunnel_post),
        )
        .route("/tunnel/code", post(tunnel_routes::tunnel_code))
        .route("/devices/key", post(server::device_key))
        .route("/providers/models", post(providers::models))
        .route("/providers/probe", post(providers::probe))
        .route(
            "/providers/keyed",
            put(providers::keyed).delete(providers::keyed),
        )
        .route("/vault/status", get(vault::status))
        .route("/vault/lock", post(vault::lock))
        .route("/vault/unlock", post(vault::unlock))
        .route("/vault/pin", post(vault::create_pin_route))
        .route("/vault/pin/change", post(vault::change_pin_route))
        .route(
            "/vault/credentials",
            get(vault::credentials_list).post(vault::credentials_add),
        )
        .route("/vault/credentials/remove", post(vault::credentials_remove))
        .route("/vault/credentials/update", post(vault::credentials_update))
        .route("/vault/credentials/auto", post(vault::credentials_auto))
        .route("/vault/credentials/icon", get(vault::credentials_icon))
        .route("/connectors", get(connectors::get))
        .route("/connectors/import", post(connectors::import))
        .route("/voice/prepare", post(voice_routes::prepare))
        .route("/voice/test", post(voice_routes::test_speak))
        .route(
            "/voice/test/transcribe",
            post(voice_routes::test_transcribe),
        )
        .route("/dictation/prepare", post(dictation::prepare))
        .route("/dictation/release", post(dictation::release))
        .route("/dictation/transcribe", post(dictation::transcribe))
        .route("/dictation/foreground", post(dictation::foreground))
        .route("/dictation/focus", post(dictation::focus))
        .route("/dictation/type", post(dictation::type_text))
        .route("/memory/prepare", post(memory_routes::prepare))
        .route("/call", post(call::routes::message_call))
        .route("/call/live", get(call::live::call_live))
        .route("/call/status", get(call::routes::status))
        .route("/call/audio", get(call::routes::audio))
        .route("/browser/live", get(browser::browser_live));
    let google = state.google.clone();
    if google.is_none() {
        app = app
            .route(
                "/integrations/google/callback",
                get(google::callback_unavailable),
            )
            .route("/integrations/google", get(google::status_unavailable))
            .route("/integrations/google/auth", post(google::auth_unavailable))
            .route(
                "/integrations/google/disconnect",
                post(google::disconnect_unavailable),
            );
    }
    let app = app
        .fallback(unknown_route)
        .method_not_allowed_fallback(unknown_route)
        .with_state(state.clone())
        .layer(DefaultBodyLimit::max(http::MAX_AUDIO_UPLOAD));
    let app = match google {
        Some(service) => app
            .merge(crate::integrations::public_router(service.clone()))
            .merge(crate::integrations::authed_router(service).layer(
                axum::middleware::from_fn_with_state(state.clone(), google::require_bearer),
            )),
        None => app,
    };
    app.layer(middleware::from_fn_with_state(state, recover_prompts))
}

async fn unknown_route(State(state): State<Shared>, headers: HeaderMap) -> Response {
    if is_authorized(&state, &headers) {
        http::not_found()
    } else {
        http::unauthorized()
    }
}

async fn recover_prompts(State(state): State<Shared>, request: Request, next: Next) -> Response {
    recovery::ensure_recovered(&state);
    next.run(request).await
}

pub(crate) use super::core::{is_admin, is_authorized};
pub use super::http::{query_pairs, query_param};
