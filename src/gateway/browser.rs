//! Browser live viewer: the handoff hub mounts lazily on the per-instance push runtime.
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use axum::extract::State;
use axum::extract::ws::WebSocketUpgrade;
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::Response;
use kou_protocol::{HandoffDoneEvent, HandoffEvent, HandoffStatus, PushEvent, TicketScope};
use serde_json::{Map, Value};

use super::auth;
use super::devices::now_ms;
use super::http;
use super::push::PushRuntime;
use super::push::messages::{session_of, spawn_notify};
use super::router::{GatewayState, Shared, query_param};
use crate::tools::browser::{
    BrowserHandoffHub, BrowserHandoffPublisher, BrowserLaunchOptions, BrowserSession,
    HandoffCloseStatus, SessionDeps, axum_socket,
};

static INSTALLED_HUBS: OnceLock<Mutex<HashMap<PathBuf, BrowserHandoffHub>>> = OnceLock::new();

fn hub_key(data_dir: &Path) -> PathBuf {
    std::fs::canonicalize(data_dir).unwrap_or_else(|_| data_dir.to_path_buf())
}

fn installed_hub(state: &GatewayState) -> Option<BrowserHandoffHub> {
    let data_dir = state.data_dir.as_ref()?;
    INSTALLED_HUBS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(&hub_key(data_dir))
        .cloned()
}

struct PushHandoffPublisher {
    state: Arc<GatewayState>,
}

impl BrowserHandoffPublisher for PushHandoffPublisher {
    fn open(&self, handoff_id: &str, message: &str, expires_at: i64, session_id: &str) -> i64 {
        let session = session_of(&self.state, Some(session_id));
        let Some(events) = self.state.events.clone() else {
            return 0;
        };
        let event = PushEvent::Handoff(HandoffEvent {
            id: 0,
            at: now_ms(),
            session_id: Some(session.clone()),
            call_id: None,
            handoff_id: handoff_id.to_owned(),
            message: message.to_owned(),
            expires_at,
        });
        let Ok(id) = events.append_new(event) else {
            return 0;
        };
        let mut extra = Map::new();
        extra.insert("sessionId".to_owned(), Value::String(session));
        extra.insert("handoffId".to_owned(), Value::String(handoff_id.to_owned()));
        extra.insert("expiresAt".to_owned(), Value::Number(expires_at.into()));
        spawn_notify(
            self.state.push_runtime().notify(&self.state),
            &self.state,
            message.to_owned(),
            id,
            "handoff",
            extra,
        );
        id
    }

    fn close(&self, handoff_id: &str, status: HandoffCloseStatus, session_id: &str) {
        let session = session_of(&self.state, Some(session_id));
        let Some(events) = self.state.events.clone() else {
            return;
        };
        let status = match status {
            HandoffCloseStatus::Confirmed => HandoffStatus::Confirmed,
            HandoffCloseStatus::Expired => HandoffStatus::Expired,
            HandoffCloseStatus::Cancelled => HandoffStatus::Cancelled,
        };
        let event = PushEvent::HandoffDone(HandoffDoneEvent {
            id: 0,
            at: now_ms(),
            session_id: Some(session.clone()),
            handoff_id: handoff_id.to_owned(),
            status,
        });
        let Ok(id) = events.append_new(event) else {
            return;
        };
        let mut extra = Map::new();
        extra.insert("sessionId".to_owned(), Value::String(session));
        extra.insert("handoffId".to_owned(), Value::String(handoff_id.to_owned()));
        extra.insert(
            "status".to_owned(),
            Value::String(status_key(status).to_owned()),
        );
        spawn_notify(
            self.state.push_runtime().notify(&self.state),
            &self.state,
            "Browser control finished".to_owned(),
            id,
            "handoff-done",
            extra,
        );
    }
}

fn status_key(status: HandoffStatus) -> &'static str {
    match status {
        HandoffStatus::Confirmed => "confirmed",
        HandoffStatus::Expired => "expired",
        HandoffStatus::Cancelled => "cancelled",
    }
}

fn install_hub(state: &Arc<GatewayState>, session: Arc<BrowserSession>) -> BrowserHandoffHub {
    let hub = BrowserHandoffHub::new(session, None);
    hub.set_publisher(Arc::new(PushHandoffPublisher {
        state: state.clone(),
    }));
    hub
}

fn session_for_state(state: &GatewayState) -> Arc<BrowserSession> {
    let mut options = BrowserLaunchOptions::default();
    let mut deps = SessionDeps::default();
    if let Some(data_dir) = &state.data_dir {
        options.profile_dir = data_dir.join("browser-profile");
        deps.tabs_path = Some(data_dir.join("browser-tabs.json"));
    }
    Arc::new(BrowserSession::with_options(options, deps))
}

/// Attaches the composed browser hub to the gateway's event feed and live route.
pub fn install_browser_handoff(state: &Arc<GatewayState>, hub: BrowserHandoffHub) {
    hub.set_publisher(Arc::new(PushHandoffPublisher {
        state: state.clone(),
    }));
    if let Some(data_dir) = &state.data_dir {
        INSTALLED_HUBS
            .get_or_init(|| Mutex::new(HashMap::new()))
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(hub_key(data_dir), hub.clone());
    }
    let _ = state.push_runtime().browser_cell().set(hub);
}

/// The hub `/browser/live` uses, sharing the composed session with the browser tool.
pub fn browser_hub_for(state: &Arc<GatewayState>) -> BrowserHandoffHub {
    state.push_runtime().browser_hub(state)
}

impl PushRuntime {
    pub fn browser_hub(&self, state: &Arc<GatewayState>) -> BrowserHandoffHub {
        if let Some(hub) = installed_hub(state) {
            return hub;
        }
        self.browser_cell()
            .get_or_init(|| install_hub(state, session_for_state(state)))
            .clone()
    }

    pub fn browser_hub_with_session(
        &self,
        state: &Arc<GatewayState>,
        session: Arc<BrowserSession>,
    ) -> BrowserHandoffHub {
        self.browser_cell()
            .get_or_init(|| install_hub(state, session))
            .clone()
    }
}

fn live_device(state: &GatewayState, headers: &HeaderMap, uri: &Uri) -> Option<String> {
    let bearer = auth::bearer(headers);
    let token = if !bearer.is_empty() {
        bearer
    } else {
        let ticket = query_param(uri, "ticket").unwrap_or_default();
        let ticket = ticket.trim();
        if ticket.is_empty() {
            return None;
        }
        state.tickets.consume(ticket, TicketScope::BrowserLive)?
    };
    if token.is_empty() {
        return None;
    }
    state.devices.authenticate(&token)
}

pub async fn browser_live(
    State(state): State<Shared>,
    headers: HeaderMap,
    uri: Uri,
    ws: WebSocketUpgrade,
) -> Response {
    if live_device(&state, &headers, &uri).is_none() {
        return http::unauthorized();
    }
    let id = query_param(&uri, "id")
        .unwrap_or_default()
        .trim()
        .to_owned();
    if id.is_empty() {
        return http::error(StatusCode::BAD_REQUEST, "invalid_request");
    }
    ws.on_upgrade(move |socket| async move {
        let viewer = axum_socket(socket);
        let hub = state.push_runtime().browser_hub(&state);
        hub.accept(viewer, &id).await;
    })
}
