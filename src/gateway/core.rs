//! Core gateway handlers: health, pairing, notifications, tickets and device administration.
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::Response;
use kou_protocol::{
    DeviceRevokeRequest, HealthResponse, InstanceNameRequest, InstanceNameResponse, PairRequest,
    PairResponse, PublicDevice, TicketRequest,
};

use super::devices::MAX_DEVICES;
use serde::Deserialize;
use serde_json::json;

use super::auth;
use super::http;
use super::pending;
use super::router::{GatewayState, Shared};

pub(crate) fn is_admin(state: &GatewayState, headers: &HeaderMap) -> bool {
    auth::is_host_admin_token(state.host_admin_token.as_deref(), auth::host_token(headers))
}

pub(crate) fn is_authorized(state: &GatewayState, headers: &HeaderMap) -> bool {
    let token = auth::bearer(headers);
    !token.is_empty() && state.devices.authenticate(&token).is_some()
}

pub(crate) async fn health(State(state): State<Shared>) -> Response {
    http::json(
        StatusCode::OK,
        HealthResponse {
            ok: true,
            version: Some(state.version.clone()),
            min_android_version_code: Some(state.min_android_version_code),
            instance_id: Some(state.instance_id.clone()),
        },
    )
}

fn pair_address(headers: &HeaderMap) -> String {
    let forwarded = headers
        .get("cf-connecting-ip")
        .or_else(|| headers.get("x-forwarded-for"))
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .split(',')
        .next()
        .unwrap_or("")
        .trim();
    if forwarded.is_empty() {
        "unknown".to_owned()
    } else {
        forwarded.to_owned()
    }
}

pub(crate) async fn pair(State(state): State<Shared>, headers: HeaderMap, body: Bytes) -> Response {
    let Some(pairing) = &state.pairing else {
        return http::unavailable(Some("pairing"));
    };
    if let Err(error) = pairing.check_pair_attempt(&pair_address(&headers)) {
        let mut response = http::json(error.status, json!({ "error": error.message }));
        if let Some(retry_after) = error.retry_after
            && let Ok(value) = axum::http::HeaderValue::from_str(&retry_after.to_string())
        {
            response
                .headers_mut()
                .insert(axum::http::header::RETRY_AFTER, value);
        }
        return response;
    }
    let request = match http::parse_json::<PairRequest>(&body) {
        Ok(request) => request,
        Err(response) => return response,
    };
    match pairing.pair(request) {
        Ok(paired) => {
            let response = PairResponse {
                server: super::tunnel_state::current_url(&state),
                name: super::server::instance_name(&state),
                ..paired
            };
            let mut response = http::json(StatusCode::OK, response);
            response.headers_mut().insert(
                axum::http::header::CACHE_CONTROL,
                axum::http::HeaderValue::from_static("no-store"),
            );
            response
        }
        Err(error) => match error.message.as_str() {
            "already_linked" => http::json(
                StatusCode::CONFLICT,
                json!({
                    "error": "This phone is already linked to this server",
                    "code": "already_linked",
                }),
            ),
            "full" => http::json(
                StatusCode::CONFLICT,
                json!({
                    "error": format!(
                        "There are already {} active devices: revoke one to pair another",
                        MAX_DEVICES
                    ),
                    "code": "full",
                }),
            ),
            _ => http::error(error.status, error.message),
        },
    }
}

pub(crate) async fn notify_info(State(state): State<Shared>, headers: HeaderMap) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    if state.data_dir.is_some() {
        let info = state
            .push_runtime()
            .notify(&state)
            .map(|service| {
                json!({
                    "publicKey": service.public_key(),
                    "instanceId": service.relay_id(),
                    "relay": service.relay(),
                })
            })
            .unwrap_or_else(|| json!({ "publicKey": "", "instanceId": "", "relay": "" }));
        return http::json(StatusCode::OK, info);
    }
    http::json(
        StatusCode::OK,
        json!({ "publicKey": "", "instanceId": "", "relay": "" }),
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NotifyRegister {
    #[serde(default)]
    token: Option<String>,
    #[serde(default)]
    key: Option<String>,
}

pub(crate) async fn notify_register(
    State(state): State<Shared>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let request = match http::parse_json::<NotifyRegister>(&body) {
        Ok(request) => request,
        Err(response) => return response,
    };
    if state.data_dir.is_some() {
        let Some(service) = state.push_runtime().notify(&state) else {
            return http::error(StatusCode::NOT_FOUND, "not available on this instance");
        };
        let token = auth::bearer(&headers);
        let saved = service
            .register(
                &token,
                request.token.as_deref().unwrap_or(""),
                request.key.as_deref().unwrap_or(""),
            )
            .await;
        return http::json(
            if saved {
                StatusCode::OK
            } else {
                StatusCode::BAD_REQUEST
            },
            json!({
                "ok": saved,
                "publicKey": service.public_key(),
                "instanceId": service.relay_id(),
            }),
        );
    }
    http::error(StatusCode::NOT_FOUND, "not available on this instance")
}

pub(crate) async fn ticket(
    State(state): State<Shared>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let request = match http::parse_json::<TicketRequest>(&body) {
        Ok(request) => request,
        Err(response) => return response,
    };
    let token = auth::bearer(&headers);
    let issued = state
        .tickets
        .issue(&token, request.scope, http::random_ticket());
    http::json(StatusCode::OK, json!({ "ticket": issued }))
}

pub(crate) async fn instance_name(
    State(state): State<Shared>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let request = match http::parse_body::<InstanceNameRequest>(&body, false) {
        Ok(request) => request,
        Err(response) => return response,
    };
    let name = request.name.trim();
    if name.is_empty() || name.chars().count() > 60 || name.contains(['\r', '\n']) {
        return http::error(
            StatusCode::BAD_REQUEST,
            "Enter a name between 1 and 60 characters.",
        );
    }
    if let Err(message) =
        super::server::set_instance_name(state.data_dir.as_deref(), &state.instance_id, name)
    {
        return http::error(StatusCode::INTERNAL_SERVER_ERROR, message);
    }
    http::json(
        StatusCode::OK,
        InstanceNameResponse {
            name: name.to_owned(),
        },
    )
}

fn list_devices(state: &GatewayState) -> Vec<PublicDevice> {
    match &state.device_admin {
        Some(admin) => admin.list().devices,
        None => Vec::new(),
    }
}

pub(crate) async fn devices(State(state): State<Shared>, headers: HeaderMap) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let self_id = state.devices.authenticate(&auth::bearer(&headers));
    http::json(
        StatusCode::OK,
        json!({
            "devices": list_devices(&state),
            "selfId": self_id,
        }),
    )
}

fn revoke_with(state: &GatewayState, id: &str) -> Response {
    let Some(admin) = &state.device_admin else {
        return http::unavailable(None);
    };
    match admin.revoke(Some(id)) {
        Ok(response) => http::json(
            if response.ok {
                StatusCode::OK
            } else {
                StatusCode::NOT_FOUND
            },
            json!({ "ok": response.ok }),
        ),
        Err(error) => http::error(error.status, error.message),
    }
}

pub(crate) async fn revoke(
    State(state): State<Shared>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if headers.contains_key("x-kou-host-token") {
        if !is_admin(&state, &headers) {
            return http::error(StatusCode::FORBIDDEN, "invalid host token");
        }
        let request = match http::parse_body::<DeviceRevokeRequest>(&body, false) {
            Ok(request) => request,
            Err(response) => return response,
        };
        let id = request.id.as_deref().map(str::trim).unwrap_or("");
        if id.is_empty() {
            return http::error(StatusCode::BAD_REQUEST, "missing device id");
        }
        return revoke_with(&state, id);
    }
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let request = match http::parse_body::<DeviceRevokeRequest>(&body, false) {
        Ok(request) => request,
        Err(response) => return response,
    };
    let Some(own) = state.devices.authenticate(&auth::bearer(&headers)) else {
        return http::unauthorized();
    };
    let requested = request.id.as_deref().map(str::trim).unwrap_or("");
    let id = if requested.is_empty() {
        own.as_str()
    } else {
        requested
    };
    if id != own {
        return http::error(
            StatusCode::FORBIDDEN,
            "Only the server host can revoke another device",
        );
    }
    revoke_with(&state, id)
}

pub(crate) async fn pending_route(state: State<Shared>, headers: HeaderMap, uri: Uri) -> Response {
    pending::pending(state, headers, uri).await
}
