//! Notification intake configuration validation, shared by stored routines and the tool.
pub use super::model::RoutineNotifications;

pub fn validate_notifications_config(
    notifications: &mut RoutineNotifications,
) -> Result<(), String> {
    super::validate::validate_notifications(notifications)
}
