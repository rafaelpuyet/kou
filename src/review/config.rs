// Review configuration read from the raw configuration kept by `Config`.
use serde_json::Value;

use crate::config::Config;

/// Cap on the review summary kept in the system log.
pub const REVIEW_SUMMARY_LIMIT: usize = 500;
/// Cap on the review report kept in the day's activity reports for Dreaming.
pub const REVIEW_REPORT_LIMIT: usize = 4000;
/// Cap on the journal account a review leaves for the day's activity reports.
pub const REVIEW_JOURNAL_LIMIT: usize = 4000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReviewConfig {
    pub enabled: bool,
}

impl Default for ReviewConfig {
    fn default() -> Self {
        ReviewConfig { enabled: true }
    }
}

impl ReviewConfig {
    /// Reads `review.enabled` from the raw configuration kept by `Config`.
    pub fn from_config(config: &Config) -> Self {
        review_config_from_extras(&config.raw_extras)
    }
}

fn config_from_section(section: Option<&Value>) -> ReviewConfig {
    let disabled = section
        .and_then(Value::as_object)
        .and_then(|map| map.get("enabled"))
        == Some(&Value::Bool(false));
    ReviewConfig { enabled: !disabled }
}

pub fn read_review_config(raw_config: &Value) -> ReviewConfig {
    config_from_section(raw_config.as_object().and_then(|map| map.get("review")))
}

pub fn review_config_from_extras(extras: &serde_json::Map<String, Value>) -> ReviewConfig {
    config_from_section(extras.get("review"))
}
