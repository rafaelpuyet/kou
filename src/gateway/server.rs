//! Server administration helpers shared by several routes: instance name overrides and
//! device key enrollment.
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use kou_protocol::{DeviceKeyRequest, DeviceKeyResponse};

use super::http;
use super::router::{GatewayState, is_authorized};
use crate::atomic::write_atomic;
use crate::tools::computer::{ComputerController, ComputerStatus};

static NAMES: OnceLock<Mutex<HashMap<PathBuf, String>>> = OnceLock::new();

/// What the host reports for computer control: whether the desktop can be driven and is in use.
pub type ComputerStatusProvider = Arc<dyn Fn() -> ComputerStatus + Send + Sync>;

static COMPUTER_STATUS: OnceLock<Mutex<Option<ComputerStatusProvider>>> = OnceLock::new();

fn computer_provider() -> &'static Mutex<Option<ComputerStatusProvider>> {
    COMPUTER_STATUS.get_or_init(|| Mutex::new(None))
}

pub fn install_computer_status_provider(provider: ComputerStatusProvider) {
    *computer_provider()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(provider);
}

/// Installs the provider backed by the composed runtime's computer controller.
pub fn install_computer_controller(controller: Arc<ComputerController>) {
    install_computer_status_provider(Arc::new(move || controller.status()));
}

pub fn forget_computer_status_provider() {
    *computer_provider()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
}

fn names() -> &'static Mutex<HashMap<PathBuf, String>> {
    NAMES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn name_key(state: &GatewayState) -> PathBuf {
    match &state.data_dir {
        Some(data_dir) => std::fs::canonicalize(data_dir).unwrap_or_else(|_| data_dir.clone()),
        None => PathBuf::from(format!("instance:{}", state.instance_id)),
    }
}

fn name_file(data_dir: &Path) -> PathBuf {
    data_dir.join("push").join("instance-name.txt")
}

/// The name the server currently answers with: runtime override, attached name or saved file.
pub(crate) fn instance_name(state: &GatewayState) -> Option<String> {
    let key = name_key(state);
    if let Some(name) = names()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(&key)
        .cloned()
    {
        return Some(name);
    }
    if let Some(name) = state
        .instance_name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
    {
        return Some(name.to_owned());
    }
    let data_dir = state.data_dir.as_deref()?;
    let saved = fs::read_to_string(name_file(data_dir)).ok()?;
    let trimmed = saved.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

/// Persists a validated instance name and updates what the running server answers.
pub fn set_instance_name(
    data_dir: Option<&Path>,
    instance_id: &str,
    name: &str,
) -> Result<(), String> {
    if let Some(data_dir) = data_dir {
        let path = name_file(data_dir);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        write_atomic(&path, name).map_err(|error| error.to_string())?;
    }
    let key = match data_dir {
        Some(data_dir) => {
            std::fs::canonicalize(data_dir).unwrap_or_else(|_| data_dir.to_path_buf())
        }
        None => PathBuf::from(format!("instance:{instance_id}")),
    };
    names()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(key, name.to_owned());
    Ok(())
}

pub fn clear_instance_name(data_dir: &Path) {
    let key = std::fs::canonicalize(data_dir).unwrap_or_else(|_| data_dir.to_path_buf());
    names()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(&key);
}

fn notify_identity(state: &GatewayState) -> (String, String) {
    if state.data_dir.is_some()
        && let Some(service) = state.push_runtime().notify(state)
    {
        return (service.public_key(), service.relay_id());
    }
    (String::new(), String::new())
}

pub async fn computer_status(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let provider = computer_provider()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    let status = provider
        .map(|provider| provider())
        .unwrap_or(ComputerStatus {
            active: false,
            available: false,
        });
    http::json(
        StatusCode::OK,
        serde_json::json!({ "active": status.active, "available": status.available }),
    )
}

pub async fn device_key(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let request: DeviceKeyRequest = match http::parse_body(&body, false) {
        Ok(request) => request,
        Err(response) => return response,
    };
    let Some(pairing) = &state.pairing else {
        return http::unavailable(None);
    };
    let token = super::auth::bearer(&headers);
    let saved = match pairing.set_device_key(&token, request.public_key.as_deref()) {
        Ok(saved) => saved,
        Err(error) => return http::error(error.status, error.message),
    };
    let (public_key, instance_id) = notify_identity(&state);
    let status = if saved {
        StatusCode::OK
    } else {
        StatusCode::BAD_REQUEST
    };
    http::json(
        status,
        DeviceKeyResponse {
            ok: saved,
            public_key,
            instance_id,
        },
    )
}
