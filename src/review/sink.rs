// Output boundary of a review: system logs and the day's activity reports.
use std::path::Path;

use crate::memory::{ActivityReportOptions, MemoryOptions, append_activity_report};

pub trait ReviewSink: Send + Sync {
    fn log(&self, message: &str);
    fn append_activity(
        &self,
        data_dir: &Path,
        date: &str,
        body: &str,
        memory_opts: Option<&MemoryOptions>,
        entry_key: Option<&str>,
        when: ActivityReportOptions,
    ) -> Result<String, String>;
}

#[derive(Debug, Default)]
pub struct DefaultReviewSink;

impl ReviewSink for DefaultReviewSink {
    fn log(&self, message: &str) {
        crate::util::logger::info(message);
    }

    fn append_activity(
        &self,
        data_dir: &Path,
        date: &str,
        body: &str,
        memory_opts: Option<&MemoryOptions>,
        entry_key: Option<&str>,
        when: ActivityReportOptions,
    ) -> Result<String, String> {
        append_activity_report(data_dir, date, body, memory_opts, entry_key, Some(when))
            .map_err(|error| error.to_string())
    }
}
