//! Provider connector routes: declare, detect and import credentials already on this machine.
use std::sync::{Arc, Mutex, OnceLock};

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, Uri, header};
use axum::response::Response;
use kou_protocol::{ConnectorImportRequest, ConnectorsResponse};

use super::http;
use super::router::{GatewayState, is_authorized, query_pairs};
use crate::connectors::{
    ProbeTransport, ReqwestProbeTransport, declare_entries, detect_entries, import_and_probe,
    user_home,
};

#[derive(Clone)]
struct ConnectorOverride {
    home: String,
    transport: Arc<dyn ProbeTransport>,
}

static OVERRIDE: OnceLock<Mutex<Option<ConnectorOverride>>> = OnceLock::new();

fn override_lock() -> &'static Mutex<Option<ConnectorOverride>> {
    OVERRIDE.get_or_init(|| Mutex::new(None))
}

/// Replaces the home directory and probe transport, for tests that must not touch the network.
pub fn set_connector_override(home: impl Into<String>, transport: Arc<dyn ProbeTransport>) {
    *override_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(ConnectorOverride {
        home: home.into(),
        transport,
    });
}

pub fn clear_connector_override() {
    *override_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
}

fn home_and_transport() -> (String, Arc<dyn ProbeTransport>) {
    if let Some(current) = override_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
    {
        return (current.home, current.transport);
    }
    let home = user_home(|name| std::env::var(name).ok());
    (home, Arc::new(ReqwestProbeTransport))
}

pub(crate) fn probe_transport() -> Arc<dyn ProbeTransport> {
    home_and_transport().1
}

pub async fn get(State(state): State<Arc<GatewayState>>, headers: HeaderMap, uri: Uri) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let detect = query_pairs(&uri)
        .into_iter()
        .find_map(|(key, value)| (key == "detect").then_some(value))
        .map(|value| value == "1")
        .unwrap_or(false);
    let (home, _) = home_and_transport();
    let connectors = if detect {
        detect_entries(&home)
    } else {
        declare_entries(&home)
    };
    http::json(StatusCode::OK, ConnectorsResponse { connectors })
}

pub async fn import(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let request: ConnectorImportRequest = match http::parse_body(&body, false) {
        Ok(request) => request,
        Err(response) => return response,
    };
    if request.connector.is_empty() || request.source.is_empty() {
        return http::error(StatusCode::BAD_REQUEST, "missing connector or source");
    }
    let (home, transport) = home_and_transport();
    let credential = match import_and_probe(
        transport.as_ref(),
        &request.connector,
        &request.source,
        &home,
    )
    .await
    {
        Ok(response) => response,
        Err(_) => return http::error(StatusCode::BAD_REQUEST, "import_failed"),
    };
    let mut response = http::json(StatusCode::OK, credential);
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    response
}
