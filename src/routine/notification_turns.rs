//! Notification turns in a bound chat: stable ids, message name and durable results.
use crate::util::uuid::random_uuid;
use std::path::Path;

use sha2::{Digest, Sha256};

use super::sessions::{
    NotificationMarker, RoutinePhase, RoutineReport, RoutineSession, save_routine_session,
};
use super::store::routine_job_version;
use super::{NotificationCase, RoutineError, RoutineJob};

pub const NOTIFICATION_MESSAGE_NAME: &str = "routine_notification";

pub use super::notification_batch::notification_case_text;

fn sha256_hex(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

pub fn notification_version_tag(job: &RoutineJob) -> String {
    sha256_hex(&routine_job_version(job))
        .chars()
        .take(16)
        .collect()
}

pub fn notification_turn_id(job: &RoutineJob, case_id: &str, revision: i64) -> String {
    format!(
        "{NOTIFICATION_MESSAGE_NAME}:{case_id}:{revision}:{}",
        notification_version_tag(job)
    )
}

pub fn notification_turn_id_for_case(job: &RoutineJob, case: &NotificationCase) -> String {
    notification_turn_id(job, &case.id, case.revision)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedNotificationTurnId {
    pub case_id: String,
    pub revision: i64,
    pub version: String,
}

pub fn parse_notification_turn_id(id: &str) -> Option<ParsedNotificationTurnId> {
    let parts: Vec<&str> = id.split(':').collect();
    if parts.len() != 4 || parts[0] != NOTIFICATION_MESSAGE_NAME {
        return None;
    }
    let raw_revision = parts[2].trim();
    let parsed = if raw_revision.is_empty() {
        0.0
    } else {
        raw_revision.parse::<f64>().ok()?
    };
    if !parsed.is_finite() || parsed.fract() != 0.0 || parsed < 0.0 || parsed > i64::MAX as f64 {
        return None;
    }
    if parts[1].is_empty() || parts[3].is_empty() {
        return None;
    }
    Some(ParsedNotificationTurnId {
        case_id: parts[1].to_owned(),
        revision: parsed as i64,
        version: parts[3].to_owned(),
    })
}

/// Records the closed notification turn: one complete scheduled session carrying the marker.
pub fn save_notification_result(
    data_dir: &Path,
    job: &RoutineJob,
    marker: &NotificationMarker,
    status: &str,
) -> Result<(), RoutineError> {
    let mut session = RoutineSession::new(
        format!("routine-{}", random_uuid()),
        job.name.clone(),
        None,
        "scheduled",
        Some(marker.clone()),
    );
    session.phase = RoutinePhase::Complete;
    session.report = Some(RoutineReport {
        tools: None,
        summary: None,
        status: Some(status.to_owned()),
    });
    save_routine_session(data_dir, &session)
}

pub fn is_shutdown_error(error: &str) -> bool {
    error.contains("ServerShutdownInterrupt")
        || error == "[gateway] closed"
        || error.to_lowercase().contains("server shutdown")
}

pub fn notification_timestamp() -> String {
    super::time::now_iso()
}
