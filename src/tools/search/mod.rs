//! Search helpers shared by the file and history tools.
pub mod glob;
pub mod search_history;

pub use glob::{glob_to_regex, glob_to_regex_text};
pub use search_history::SearchHistoryTool;

pub const DEFAULT_SEARCH_TIMEOUT_MS: u64 = 60_000;

/// 60 s by default, `KOU_SEARCH_TIMEOUT_MS` to override (tests and tuning).
pub fn search_timeout_ms(lookup: &dyn Fn(&str) -> Option<String>) -> u64 {
    lookup("KOU_SEARCH_TIMEOUT_MS")
        .and_then(|raw| raw.trim().parse::<f64>().ok())
        .filter(|value| value.is_finite() && *value > 0.0)
        .map(|value| value.floor() as u64)
        .unwrap_or(DEFAULT_SEARCH_TIMEOUT_MS)
}
