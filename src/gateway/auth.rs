//! Bearer tokens, short-lived tickets and the host admin token.
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::http::HeaderMap;
use kou_protocol::TicketScope;

/// How long a ticket lives. The client opens a socket with it right away.
pub const TICKET_LIFETIME: Duration = Duration::from_secs(60);

/// A device credential the server knows: only its hash is stored, as the database does.
pub trait DeviceToken: Send + Sync {
    /// `None` when the token is unknown or revoked.
    fn authenticate(&self, token: &str) -> Option<String>;

    /// Live device ids, when the store can enumerate them; `None` keeps every notified device.
    fn active_device_ids(&self) -> Option<Vec<String>> {
        None
    }

    /// Ed25519 signature over an approval challenge by the device that owns `token`.
    fn verify_signature(&self, _token: &str, _challenge: &str, _signature: Option<&str>) -> bool {
        false
    }
}

impl DeviceToken for std::collections::HashSet<String> {
    fn authenticate(&self, token: &str) -> Option<String> {
        self.contains(token).then(|| token.to_owned())
    }
}

#[derive(Debug, Clone)]
pub struct Ticket {
    pub token: String,
    pub scope: TicketScope,
    pub expires_at: Instant,
}

/// Tickets for the media, call and browser sockets: one use, one scope, sixty seconds.
#[derive(Debug, Default)]
pub struct TicketStore {
    tickets: Mutex<HashMap<String, Ticket>>,
}

impl TicketStore {
    pub fn issue(&self, token: &str, scope: TicketScope, ticket: String) -> String {
        let mut tickets = self.tickets.lock().expect("ticket store");
        tickets.retain(|_, entry| entry.expires_at > Instant::now());
        tickets.insert(
            ticket.clone(),
            Ticket {
                token: token.to_owned(),
                scope,
                expires_at: Instant::now() + TICKET_LIFETIME,
            },
        );
        ticket
    }

    pub fn consume(&self, ticket: &str, scope: TicketScope) -> Option<String> {
        let mut tickets = self.tickets.lock().expect("ticket store");
        let entry = tickets.get(ticket)?;
        if entry.expires_at <= Instant::now() || entry.scope != scope {
            return None;
        }
        tickets.remove(ticket).map(|entry| entry.token)
    }

    pub fn peek(&self, ticket: &str, scope: TicketScope) -> Option<String> {
        let tickets = self.tickets.lock().expect("ticket store");
        let entry = tickets.get(ticket)?;
        (entry.expires_at > Instant::now() && entry.scope == scope).then(|| entry.token.clone())
    }
}

/// The credential a request carries in `Authorization: Bearer …`, if any.
pub fn bearer(headers: &HeaderMap) -> String {
    headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .map(|token| token.trim().to_owned())
        .unwrap_or_default()
}

/// The host admin token is compared in constant time: a byte-by-byte early exit leaks it.
pub fn is_host_admin_token(expected: Option<&str>, given: Option<&str>) -> bool {
    let (Some(expected), Some(given)) = (expected, given) else {
        return false;
    };
    let expected = expected.trim();
    let given = given.trim();
    if expected.len() != given.len() || expected.is_empty() {
        return false;
    }
    expected
        .as_bytes()
        .iter()
        .zip(given.as_bytes())
        .fold(0u8, |acc, (a, b)| acc | (a ^ b))
        == 0
}

/// The `x-kou-host-token` header the desktop host uses for administration.
pub fn host_token(headers: &HeaderMap) -> Option<&str> {
    headers
        .get("x-kou-host-token")
        .and_then(|value| value.to_str().ok())
}
