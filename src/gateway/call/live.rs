//! The call and browser WebSockets: authentication, upgrades and the call frame loop.
use std::time::Duration;

use axum::extract::State;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::Response;
use bytes::Bytes;
use kou_protocol::{CallLiveClientEvent, CallLiveServerEvent, TicketScope};

use super::invites::InviteIdentity;
use super::registry::{CALL_RETURN_MS, DisconnectOutcome};
use super::{CallInfo, FRAME_MS, SAMPLE_RATE};
use crate::gateway::auth;
use crate::gateway::http;
use crate::gateway::router::{GatewayState, Shared, query_param};

const PING_EVERY: Duration = Duration::from_secs(10);
const RESUMABLE_PING_EVERY: Duration = Duration::from_secs(3);

/// Authenticates a live socket from its bearer token or its single-use scoped ticket.
fn live_device(
    state: &GatewayState,
    headers: &HeaderMap,
    uri: &Uri,
    scope: TicketScope,
) -> Option<String> {
    let bearer = auth::bearer(headers);
    let token = if !bearer.is_empty() {
        bearer
    } else {
        let ticket = query_param(uri, "ticket").unwrap_or_default();
        let ticket = ticket.trim();
        if ticket.is_empty() {
            return None;
        }
        state.tickets.consume(ticket, scope)?
    };
    if token.is_empty() {
        return None;
    }
    state.devices.authenticate(&token)
}

enum SocketMode {
    New {
        resumable: bool,
        session_id: String,
        invite: Option<InviteIdentity>,
    },
    Resume {
        id: String,
    },
}

pub async fn call_live(
    State(state): State<Shared>,
    headers: HeaderMap,
    uri: Uri,
    ws: WebSocketUpgrade,
) -> Response {
    let Some(device) = live_device(&state, &headers, &uri, TicketScope::CallLive) else {
        return http::unauthorized();
    };
    let resumable = query_param(&uri, "resumable").as_deref() == Some("1");
    if let Some(id) = query_param(&uri, "resume") {
        if !state.calls.can_resume(&id, &device) {
            return http::error(StatusCode::GONE, "call is no longer available");
        }
        let state = state.clone();
        return ws.on_upgrade(move |socket| {
            call_socket(socket, state, device, SocketMode::Resume { id })
        });
    }
    if state.calls.busy(&device) {
        return http::error(StatusCode::CONFLICT, "the user is already in a call");
    }
    let invite = match query_param(&uri, "id") {
        Some(id) => {
            if !state.calls.invites().is_ringing(&id) {
                return http::error(StatusCode::CONFLICT, "call is not ringing");
            }
            match state.calls.take_invite(&id) {
                Some(identity) => Some(identity),
                None => return http::error(StatusCode::CONFLICT, "call is not ringing"),
            }
        }
        None => {
            if state.calls.invites().is_ringing_any() {
                return http::error(StatusCode::CONFLICT, "call is already ringing");
            }
            None
        }
    };
    let session_id = query_param(&uri, "sessionId")
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "kou".to_owned());
    let state = state.clone();
    ws.on_upgrade(move |socket| {
        call_socket(
            socket,
            state,
            device,
            SocketMode::New {
                resumable,
                session_id,
                invite,
            },
        )
    })
}

async fn call_socket(mut socket: WebSocket, state: Shared, device: String, mode: SocketMode) {
    let connection = match mode {
        SocketMode::New {
            resumable,
            session_id,
            invite,
        } => {
            let (info, connection) = match invite.as_ref() {
                Some(invite) => {
                    let info = CallInfo {
                        id: invite.id.clone(),
                        device,
                        session_id: invite.chat_session_id.clone().or(Some(session_id)),
                    };
                    let connection = state.calls.begin_invited(
                        state.call_pipeline.as_ref(),
                        info.clone(),
                        resumable,
                        invite,
                    );
                    (info, connection)
                }
                None => {
                    let info = CallInfo {
                        id: new_call_id(),
                        device,
                        session_id: Some(session_id),
                    };
                    let connection =
                        state
                            .calls
                            .begin(state.call_pipeline.as_ref(), info.clone(), resumable);
                    (info, connection)
                }
            };
            let _ = info;
            match connection {
                Some(connection) => connection,
                None => {
                    send_close(&mut socket, 1008, "Call already taken").await;
                    return;
                }
            }
        }
        SocketMode::Resume { id } => match state.calls.resume(&id, &device) {
            Some(connection) => connection,
            None => {
                send_close(&mut socket, 1008, "Call is no longer available").await;
                return;
            }
        },
    };
    let call_id = connection.call_id.clone();
    let generation = connection.generation;
    let resumable = connection.resumable;
    let ready = CallLiveServerEvent::Ready {
        listening: false,
        voice_ready: connection.voice_ready,
        sample_rate: SAMPLE_RATE,
        frame_ms: FRAME_MS,
        call_id: Some(call_id.clone()),
        turns: connection.turns,
    };
    if send_event(&mut socket, &ready).await.is_err() {
        finish_call(&state, &call_id, generation, 1006);
        return;
    }
    for event in &connection.events {
        if send_event(&mut socket, event).await.is_err() {
            finish_call(&state, &call_id, generation, 1006);
            return;
        }
    }
    crate::log_info!("[call] live client connected");
    let close_code = run_socket(&mut socket, &state, &call_id, generation, resumable).await;
    crate::log_info!("[call] live client closed ({close_code})");
    finish_call(&state, &call_id, generation, close_code);
}

async fn run_socket(
    socket: &mut WebSocket,
    state: &Shared,
    call_id: &str,
    generation: u64,
    resumable: bool,
) -> u16 {
    let ping_every = if resumable {
        RESUMABLE_PING_EVERY
    } else {
        PING_EVERY
    };
    let mut ping = tokio::time::interval(ping_every);
    ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    ping.tick().await;
    let mut poll = tokio::time::interval(Duration::from_millis(20));
    poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            message = socket.recv() => {
                match message {
                    Some(Ok(Message::Binary(bytes))) => {
                        let Some(events) = state.calls.audio(call_id, generation, &bytes) else {
                            return 1006;
                        };
                        if send_events(socket, &events).await.is_err() {
                            return 1006;
                        }
                    }
                    Some(Ok(Message::Text(text))) => {
                        match serde_json::from_str::<CallLiveClientEvent>(text.as_str()) {
                            Ok(event) => {
                                let Some(events) =
                                    state.calls.client_event(call_id, generation, event.event)
                                else {
                                    return 1006;
                                };
                                if send_events(socket, &events).await.is_err() {
                                    return 1006;
                                }
                            }
                            Err(_) => {
                                if !state.calls.touch(call_id, generation) {
                                    return 1006;
                                }
                            }
                        }
                    }
                    Some(Ok(Message::Ping(_))) | Some(Ok(Message::Pong(_))) => {
                        if !state.calls.touch(call_id, generation) {
                            return 1006;
                        }
                    }
                    Some(Ok(Message::Close(frame))) => {
                        return frame.map_or(1005, |frame| frame.code);
                    }
                    Some(Err(_)) | None => return 1006,
                }
            }
            _ = ping.tick() => {
                if !state.calls.is_current(call_id, generation) {
                    return 1006;
                }
                if resumable && send_event(socket, &CallLiveServerEvent::Ping).await.is_err() {
                    return 1006;
                }
                if socket.send(Message::Ping(Bytes::new())).await.is_err() {
                    return 1006;
                }
            }
            _ = poll.tick() => {
                let Some(events) = state.calls.poll(call_id, generation) else {
                    return 1006;
                };
                if !events.is_empty() && send_events(socket, &events).await.is_err() {
                    return 1006;
                }
            }
        }
    }
}

fn finish_call(state: &Shared, call_id: &str, generation: u64, close_code: u16) {
    if state.calls.disconnect(call_id, generation, close_code) == DisconnectOutcome::Waiting {
        let calls = state.calls.clone();
        let call_id = call_id.to_owned();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(CALL_RETURN_MS)).await;
            calls.expire(&call_id, generation);
        });
    }
}

fn new_call_id() -> String {
    use rand::Rng;
    let mut bytes = [0u8; 16];
    rand::rng().fill(&mut bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!(
        "call-{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

/// Browser handoff socket. Authentication and the upgrade are in place; the handoff hub is
/// not, so the socket fails explicitly. A browser handoff hub attaches here by reading the
/// `id` query parameter and taking over the upgraded socket instead of closing it.
pub async fn browser_live(
    State(state): State<Shared>,
    headers: HeaderMap,
    uri: Uri,
    ws: WebSocketUpgrade,
) -> Response {
    if live_device(&state, &headers, &uri, TicketScope::BrowserLive).is_none() {
        return http::unauthorized();
    }
    ws.on_upgrade(|mut socket| async move {
        let _ = send_event(
            &mut socket,
            &CallLiveServerEvent::Error {
                message: "browser automation is not available on this instance".to_owned(),
            },
        )
        .await;
        send_close(&mut socket, 1011, "browser automation is not available").await;
    })
}

async fn send_event(socket: &mut WebSocket, event: &CallLiveServerEvent) -> Result<(), ()> {
    let Ok(text) = serde_json::to_string(event) else {
        return Err(());
    };
    socket
        .send(Message::Text(text.into()))
        .await
        .map_err(|_| ())
}

async fn send_events(socket: &mut WebSocket, events: &[CallLiveServerEvent]) -> Result<(), ()> {
    for event in events {
        send_event(socket, event).await?;
    }
    Ok(())
}

async fn send_close(socket: &mut WebSocket, code: u16, reason: &'static str) {
    let _ = socket
        .send(Message::Close(Some(CloseFrame {
            code,
            reason: reason.into(),
        })))
        .await;
}
