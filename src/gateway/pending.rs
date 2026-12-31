//! The pending feed: long-poll for events newer than a cursor, with the epoch reset contract.
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::Response;
use kou_protocol::{PendingQuery, PendingResponse, PushEvent};

use super::event_store::EventStore;
use super::events::phone_event;
use super::http;
use super::router::{GatewayState, is_authorized, query_pairs};

/// The longest a request may wait for news: thirty seconds, as the clients expect.
pub const MAX_WAIT_MS: u64 = 30_000;

pub async fn pending(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let query = parse_query(&uri);
    let from = query.since.unwrap_or(0) as i64;
    let wait = query.wait.unwrap_or(0).min(MAX_WAIT_MS);
    let instance_name = super::server::instance_name(&state);
    let Some(store) = &state.events else {
        return http::json(
            StatusCode::OK,
            PendingResponse {
                events: Vec::new(),
                cursor: from,
                epoch: String::new(),
                reset: None,
                instance_name,
            },
        );
    };
    let (epoch, _) = match store.metadata() {
        Ok(metadata) => metadata,
        Err(error) => return http::error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };

    if query.epoch.as_deref().is_some_and(|client| client != epoch) {
        return http::json(
            StatusCode::OK,
            PendingResponse {
                events: Vec::new(),
                cursor: store.cursor().unwrap_or(from),
                epoch,
                reset: Some(true),
                instance_name,
            },
        );
    }

    let deadline = Instant::now() + Duration::from_millis(wait);
    let mut events = match store.since(from, 1000) {
        Ok(events) => events,
        Err(error) => return http::error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    while events.is_empty() && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(40)).await;
        match store.since(from, 1000) {
            Ok(next) => events = next,
            Err(error) => return http::error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
        }
    }

    // Advance over the events read, including approval prompts that have since closed.
    let next_cursor = events.last().map(PushEvent::id).unwrap_or(from);
    let now = chrono::Utc::now().timestamp_millis();
    let open_approvals: std::collections::HashSet<String> = store
        .pending()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|event| match event {
            PushEvent::Approval(approval) => Some(approval.request_id),
            _ => None,
        })
        .collect();
    let visible: Vec<serde_json::Value> = events
        .iter()
        .filter(|event| is_visible(&state, store, event, now, &open_approvals))
        .map(phone_event)
        .collect();

    http::json(
        StatusCode::OK,
        PendingPage {
            cursor: next_cursor,
            events: visible,
            epoch,
            instance_name,
        },
    )
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PendingPage {
    events: Vec<serde_json::Value>,
    cursor: i64,
    epoch: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    instance_name: Option<String>,
}

/// Only open prompts, ringing invitations and real conversation entries reach a device.
fn is_visible(
    state: &GatewayState,
    events: &EventStore,
    event: &PushEvent,
    now: i64,
    open_approvals: &std::collections::HashSet<String>,
) -> bool {
    match event {
        PushEvent::Approval(approval) => {
            approval.expires_at > now && open_approvals.contains(&approval.request_id)
        }
        PushEvent::CallRequest(request) => state.calls.invites().is_ringing(&request.call_id),
        PushEvent::User(user) => !events.has_clarification(user.id).unwrap_or(false),
        _ => true,
    }
}

fn parse_query(uri: &Uri) -> PendingQuery {
    let mut query = PendingQuery::default();
    for (key, value) in query_pairs(uri) {
        match key.as_str() {
            "since" => query.since = parse_u64(&value),
            "wait" => query.wait = parse_u64(&value),
            "epoch" => query.epoch = Some(value),
            _ => {}
        }
    }
    query
}

fn parse_u64(value: &str) -> Option<u64> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    trimmed.parse().ok()
}

/// The current epoch of a store, for handlers that announce a change.
pub fn epoch_of(store: &EventStore) -> String {
    store.metadata().map(|(epoch, _)| epoch).unwrap_or_default()
}
