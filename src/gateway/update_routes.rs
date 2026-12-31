//! `/update` backed by the real update service, lazily created per installation directory.
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::Response;
use kou_protocol::{UpdateState, UpdateStatus};
use serde_json::json;

use super::http;
use super::router::{GatewayState, is_admin, is_authorized, query_param};
use crate::update::{
    DesktopBridge, ExitFn, PRODUCT_VERSION, ServerInstall, ServerInstallOptions, UpdateService,
    UpdateServiceOptions, UpdateTransport, WaitForIdle, desktop_host_enabled,
};

static SERVICES: OnceLock<Mutex<HashMap<PathBuf, Arc<UpdateService>>>> = OnceLock::new();

fn registry() -> &'static Mutex<HashMap<PathBuf, Arc<UpdateService>>> {
    SERVICES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn key_for(data_dir: &Path) -> PathBuf {
    std::fs::canonicalize(data_dir).unwrap_or_else(|_| data_dir.to_path_buf())
}

/// Registers the shared update service of an installation, for the binary, hosts and tests.
pub fn install_update_service(data_dir: &Path, service: Arc<UpdateService>) {
    registry()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(key_for(data_dir), service);
}

/// Removes the cached update service for a directory; tests that reuse it start clean.
pub fn forget_update_service(data_dir: &Path) {
    registry()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(&key_for(data_dir));
}

/// Injectable seams for the update wiring: feed, runtime hooks and desktop bridge selection.
#[derive(Clone, Default)]
pub struct UpdateHooks {
    pub feed_url: Option<String>,
    pub transport: Option<Arc<dyn UpdateTransport>>,
    pub wait_for_idle: Option<WaitForIdle>,
    pub exit: Option<ExitFn>,
    pub is_busy: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
    pub desktop_host: Option<bool>,
    pub env: Option<BTreeMap<String, String>>,
    pub restart_delay_ms: Option<u64>,
    pub update_public_key: Option<String>,
}

fn idle_wait_for(is_busy: Arc<dyn Fn() -> bool + Send + Sync>) -> WaitForIdle {
    Arc::new(move || {
        let is_busy = is_busy.clone();
        Box::pin(async move {
            while is_busy() {
                tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            }
        })
    })
}

/// Builds the update service for an installation with explicit feed and runtime hooks.
pub fn build_update_service_with(
    data_dir: &Path,
    cwd: Option<&Path>,
    hooks: UpdateHooks,
) -> Arc<UpdateService> {
    let UpdateHooks {
        feed_url,
        transport,
        wait_for_idle,
        exit,
        is_busy,
        desktop_host,
        env,
        restart_delay_ms,
        update_public_key,
    } = hooks;
    let is_busy =
        is_busy.unwrap_or_else(|| Arc::new(|| false) as Arc<dyn Fn() -> bool + Send + Sync>);
    let desktop_host = desktop_host.unwrap_or_else(desktop_host_enabled);
    if desktop_host {
        let busy = is_busy.clone();
        let bridge = DesktopBridge::new(data_dir, move || busy());
        return Arc::new(UpdateService::new(UpdateServiceOptions {
            current: Some(PRODUCT_VERSION.to_owned()),
            feed_url,
            transport,
            bridge: Some(Arc::new(bridge)),
            ..UpdateServiceOptions::default()
        }));
    }
    let mut install_options = ServerInstallOptions::new(data_dir);
    install_options.base_dir = Some(cwd.unwrap_or(data_dir).to_path_buf());
    install_options.feed_url = feed_url.clone();
    install_options.transport = transport.clone();
    install_options.wait_for_idle = Some(wait_for_idle.unwrap_or_else(|| idle_wait_for(is_busy)));
    install_options.exit = exit;
    install_options.env = env;
    install_options.restart_delay_ms = restart_delay_ms;
    let install = Arc::new(ServerInstall::new(install_options));
    let mut options = UpdateServiceOptions {
        feed_url,
        transport,
        update_public_key,
        ..UpdateServiceOptions::default()
    };
    if install.layout.is_some() {
        let apply_install = install.clone();
        options.apply = Some(Arc::new(move |manifest, report| {
            let install = apply_install.clone();
            Box::pin(async move { install.apply(manifest, report) })
        }));
    }
    let can_install = install;
    options.can_apply = Some(Arc::new(move |manifest| can_install.can_apply(manifest)));
    Arc::new(UpdateService::new(options))
}

/// Builds the production update service for an installation, mirroring the server wiring.
pub fn build_update_service(data_dir: &Path, cwd: Option<&Path>) -> Arc<UpdateService> {
    build_update_service_with(data_dir, cwd, UpdateHooks::default())
}

fn build_for_state(state: &GatewayState, data_dir: &Path) -> Arc<UpdateService> {
    let runtime = state.push_runtime();
    let busy: Arc<dyn Fn() -> bool + Send + Sync> = Arc::new(move || runtime.turns().any_busy());
    build_update_service_with(
        data_dir,
        state.cwd.as_deref(),
        UpdateHooks {
            is_busy: Some(busy),
            exit: Some(Arc::new(crate::app::lifecycle::request_exit)),
            ..UpdateHooks::default()
        },
    )
}

/// Builds the update service bound to a gateway instance, waiting on its active turns.
pub fn build_update_service_for_state(state: &GatewayState) -> Option<Arc<UpdateService>> {
    let data_dir = state.data_dir.as_deref()?;
    Some(build_for_state(state, data_dir))
}

/// Builds and registers the update service of a gateway instance.
pub fn install_update_service_for_state(state: &GatewayState) -> Option<Arc<UpdateService>> {
    let data_dir = state.data_dir.as_deref()?;
    let service = build_for_state(state, data_dir);
    install_update_service(data_dir, service.clone());
    Some(service)
}

/// The service registered for this installation, or the lazily built production one.
pub fn service_for(state: &GatewayState) -> Option<Arc<UpdateService>> {
    let data_dir = state.data_dir.as_deref()?;
    let key = key_for(data_dir);
    if let Some(service) = registry()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(&key)
        .cloned()
    {
        return Some(service);
    }
    let service = build_for_state(state, data_dir);
    let mut guard = registry()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    Some(guard.entry(key).or_insert_with(|| service.clone()).clone())
}

/// Keeps the lazily built production service on a test-friendly transport when one is installed.
pub fn install_update_transport(data_dir: &Path, transport: Arc<dyn UpdateTransport>) {
    let service = build_update_service_with(
        data_dir,
        Some(data_dir),
        UpdateHooks {
            transport: Some(transport),
            desktop_host: Some(false),
            ..UpdateHooks::default()
        },
    );
    install_update_service(data_dir, service);
}

fn host_or_bearer(state: &GatewayState, headers: &HeaderMap) -> Option<Response> {
    if headers.contains_key("x-kou-host-token") {
        if !is_admin(state, headers) {
            return Some(http::error(StatusCode::FORBIDDEN, "invalid host token"));
        }
        return None;
    }
    (!is_authorized(state, headers)).then(http::unauthorized)
}

fn minimal_status() -> UpdateStatus {
    UpdateStatus {
        current: PRODUCT_VERSION.to_owned(),
        latest: None,
        available: false,
        notes: None,
        can_update: false,
        state: UpdateState::Idle,
        busy: None,
        error: None,
        checked_at: None,
    }
}

pub async fn update_get(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    if let Some(response) = host_or_bearer(&state, &headers) {
        return response;
    }
    let refresh = query_param(&uri, "refresh").as_deref() == Some("1");
    let Some(service) = service_for(&state) else {
        return http::json(StatusCode::OK, minimal_status());
    };
    http::json(StatusCode::OK, service.status(refresh).await)
}

pub async fn update_post(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Some(response) = host_or_bearer(&state, &headers) {
        return response;
    }
    if body.len() > http::MAX_BODY {
        return http::error(StatusCode::PAYLOAD_TOO_LARGE, "the request is too large");
    }
    let Some(service) = service_for(&state) else {
        return http::error(
            StatusCode::NOT_IMPLEMENTED,
            "updates are not available on this instance",
        );
    };
    match service.apply().await {
        Ok(status) => http::json(StatusCode::ACCEPTED, status),
        Err(error) => http::json(StatusCode::CONFLICT, json!({ "error": error.0 })),
    }
}
