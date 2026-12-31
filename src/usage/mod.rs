//! Local token usage ledger: append-only JSONL with tolerant reads and aggregates.
mod ledger;
mod summary;

pub use ledger::{
    USAGE_FILE, UsageDelta, UsageEntry, UsageOrigin, UsageOutcome, UsageTotals, append_usage,
    local_day, local_day_now, read_usage_entries, read_usage_since, usage_path,
};
pub use summary::{
    DayUsage, OriginUsage, ProviderModelUsage, RoutineUsage, SessionModelUsage, SessionUsage,
    SummaryOptions, UsageSummary, summarize_usage,
};
