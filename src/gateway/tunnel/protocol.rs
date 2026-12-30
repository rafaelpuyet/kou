//! Wire constants and helpers shared by the tunnel API and bridge client.
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const USER_AGENT: &str = "opentunnel-sdk/0.7.0";
pub const CLIENT_VERSION: &str = "0.1.0";
pub const DEFAULT_API: &str = "https://opentunnel.xyz";
pub const SUBPROTOCOL: &str = "opentunnel";
pub const ROOT_ROUTE: &str = "@";
pub const MAX_CONNS: usize = 256;
pub const MAX_PAYLOAD: usize = 32768;
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
pub const DEFAULT_HEARTBEAT_MS: u64 = 15_000;
pub const DEFAULT_IDLE_TIMEOUT_MS: u64 = 45_000;
pub const RECONNECT_BACKOFF_MIN_MS: u64 = 250;
pub const RECONNECT_BACKOFF_MAX_MS: u64 = 30_000;

pub fn is_valid_label(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > 63 {
        return false;
    }
    let is_alnum = |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit();
    is_alnum(bytes[0])
        && is_alnum(bytes[bytes.len() - 1])
        && bytes.iter().all(|&byte| is_alnum(byte) || byte == b'-')
}

/// Resolves the route name a TLS SNI asks for on the tunnel hostname.
pub fn route_for_sni(sni: &str, hostname: &str) -> Option<String> {
    let name = sni.to_ascii_lowercase();
    let host = hostname.to_ascii_lowercase();
    if name == host {
        return Some(ROOT_ROUTE.to_string());
    }
    let suffix = format!(".{host}");
    let label = name.strip_suffix(&suffix)?;
    is_valid_label(label).then(|| label.to_string())
}

pub fn data_frame(conn: u32, payload: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(4 + payload.len());
    frame.extend_from_slice(&conn.to_be_bytes());
    frame.extend_from_slice(payload);
    frame
}

pub fn parse_data_frame(frame: &[u8]) -> Option<(u32, &[u8])> {
    if frame.len() < 4 {
        return None;
    }
    let conn = u32::from_be_bytes([frame[0], frame[1], frame[2], frame[3]]);
    Some((conn, &frame[4..]))
}

pub fn reconnect_delay(attempt: u32) -> Duration {
    let base = RECONNECT_BACKOFF_MIN_MS
        .saturating_mul(1u64 << attempt.min(16))
        .min(RECONNECT_BACKOFF_MAX_MS);
    let half = base / 2;
    let jitter = (rand::random::<f64>() * half as f64) as u64;
    Duration::from_millis(half + jitter)
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use chrono::{Duration as ChronoDuration, Utc};

    use super::*;
    use crate::gateway::tunnel::storage::Identity;

    #[test]
    fn certificate_refresh_runs_more_often_near_expiry() {
        let ordinary = Identity {
            id: "id".into(),
            hostname: "example.test".into(),
            token: "token".into(),
            private_key: String::new(),
            certificate: String::new(),
            chain: String::new(),
            certificate_expiry: Utc::now() + ChronoDuration::days(60),
        };
        assert!(
            crate::gateway::tunnel::runner::refresh_delay_for(&ordinary) > Duration::from_secs(60)
        );
        let mut due = ordinary.clone();
        due.certificate_expiry = Utc::now() + ChronoDuration::days(10);
        assert_eq!(
            crate::gateway::tunnel::runner::refresh_delay_for(&due),
            Duration::from_secs(60)
        );
    }
}
