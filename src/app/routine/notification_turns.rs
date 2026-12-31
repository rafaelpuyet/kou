//! Durable ids and results for notification turns delivered to a bound chat.
use std::path::Path;

pub use crate::routine::NOTIFICATION_MESSAGE_NAME;
pub use crate::routine::ParsedNotificationTurnId;
pub use crate::routine::is_shutdown_error;
pub use crate::routine::notification_case_text;
use crate::routine::{NotificationMarker, RoutineJob};

pub fn notification_version_tag(job: &RoutineJob) -> String {
    crate::routine::notification_version_tag(job)
}

pub fn notification_turn_id(job: &RoutineJob, id: &str, revision: i64) -> String {
    crate::routine::notification_turn_id(job, id, revision)
}

pub fn parse_notification_turn_id(id: &str) -> Option<ParsedNotificationTurnId> {
    crate::routine::parse_notification_turn_id(id)
}

pub fn save_notification_result(
    data_dir: &Path,
    job: &RoutineJob,
    marker: &NotificationMarker,
    status: &str,
) {
    let _ = crate::routine::save_notification_result(data_dir, job, marker, status);
}

pub fn notification_timestamp() -> String {
    crate::routine::notification_timestamp()
}
