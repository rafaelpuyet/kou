//! Ledger aggregates by day, provider/model, routine, session, session/model and origin.
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap};
use std::path::Path;

use chrono::{DateTime, Local};
use serde::Serialize;

use super::ledger::{
    UsageEntry, UsageOrigin, UsageOutcome, UsageTotals, local_day, read_usage_entries,
};

#[derive(Debug, Clone, Default)]
pub struct SummaryOptions {
    pub now: Option<DateTime<Local>>,
    pub session_names: HashMap<String, String>,
    pub entries: Option<Vec<UsageEntry>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DayUsage {
    pub day: String,
    #[serde(flatten)]
    pub totals: UsageTotals,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ProviderModelUsage {
    pub provider: String,
    pub model: String,
    #[serde(flatten)]
    pub totals: UsageTotals,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RoutineUsage {
    pub name: String,
    #[serde(flatten)]
    pub totals: UsageTotals,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionUsage {
    pub session_id: String,
    pub name: String,
    #[serde(flatten)]
    pub totals: UsageTotals,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionModelUsage {
    pub session_id: String,
    pub name: String,
    pub provider: String,
    pub model: String,
    #[serde(flatten)]
    pub totals: UsageTotals,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct OriginUsage {
    pub origin: UsageOrigin,
    #[serde(flatten)]
    pub totals: UsageTotals,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummary {
    pub from: Option<String>,
    pub to: String,
    pub totals: UsageTotals,
    pub by_day: Vec<DayUsage>,
    pub by_provider_model: Vec<ProviderModelUsage>,
    pub by_routine: Vec<RoutineUsage>,
    pub by_session: Vec<SessionUsage>,
    /// Which model each session used; work without a session is only in the other tables.
    pub by_session_model: Vec<SessionModelUsage>,
    pub by_origin: Vec<OriginUsage>,
}

fn add_entry(totals: &mut UsageTotals, entry: &UsageEntry) {
    totals.requests += 1;
    if entry.outcome == UsageOutcome::Ok {
        totals.ok += 1;
    } else {
        totals.failed += 1;
    }
    totals.input_tokens += entry.input_tokens;
    totals.output_tokens += entry.output_tokens;
    totals.cache_read_tokens += entry.cache_read_tokens;
    totals.cache_write_tokens += entry.cache_write_tokens;
}

/// Case-insensitive primary order with a deterministic tie-break on the original text.
fn compare_labels(left: &str, right: &str) -> Ordering {
    left.to_lowercase()
        .cmp(&right.to_lowercase())
        .then_with(|| left.cmp(right))
}

pub fn summarize_usage(data_dir: &Path, days: u32, options: &SummaryOptions) -> UsageSummary {
    let to = match &options.now {
        Some(now) => local_day(now),
        None => crate::config::clock::local_ymd_now(),
    };
    let from = if days > 0 {
        let start = match &options.now {
            Some(now) => now.date_naive(),
            None => crate::config::clock::local_date_now(),
        } - chrono::Duration::days(i64::from(days - 1));
        Some(start.format("%Y-%m-%d").to_string())
    } else {
        None
    };

    let loaded;
    let entries: &[UsageEntry] = match &options.entries {
        Some(entries) => entries,
        None => {
            loaded = read_usage_entries(data_dir);
            &loaded
        }
    };

    let mut totals = UsageTotals::default();
    let mut by_day: BTreeMap<String, UsageTotals> = BTreeMap::new();
    let mut by_provider_model: BTreeMap<(String, String), UsageTotals> = BTreeMap::new();
    let mut by_routine: BTreeMap<String, UsageTotals> = BTreeMap::new();
    let mut by_session: BTreeMap<String, UsageTotals> = BTreeMap::new();
    let mut by_session_model: BTreeMap<(String, String, String), UsageTotals> = BTreeMap::new();
    let mut by_origin: BTreeMap<UsageOrigin, UsageTotals> = BTreeMap::new();

    for entry in entries {
        if let Some(from) = &from
            && (entry.day.as_str() < from.as_str() || entry.day.as_str() > to.as_str())
        {
            continue;
        }
        add_entry(&mut totals, entry);
        add_entry(by_day.entry(entry.day.clone()).or_default(), entry);
        let pair = (entry.provider.clone(), entry.model.clone());
        add_entry(by_provider_model.entry(pair.clone()).or_default(), entry);
        if let Some(name) = &entry.routine_name {
            add_entry(by_routine.entry(name.clone()).or_default(), entry);
        }
        if let Some(session_id) = &entry.session_id {
            add_entry(by_session.entry(session_id.clone()).or_default(), entry);
            add_entry(
                by_session_model
                    .entry((session_id.clone(), pair.0, pair.1))
                    .or_default(),
                entry,
            );
        }
        add_entry(by_origin.entry(entry.origin).or_default(), entry);
    }

    let name_for = |session_id: &str| {
        options
            .session_names
            .get(session_id)
            .cloned()
            .unwrap_or_else(|| session_id.to_owned())
    };

    let by_day = by_day
        .into_iter()
        .map(|(day, totals)| DayUsage { day, totals })
        .collect();

    let mut provider_models: Vec<ProviderModelUsage> = by_provider_model
        .into_iter()
        .map(|((provider, model), totals)| ProviderModelUsage {
            provider,
            model,
            totals,
        })
        .collect();
    provider_models.sort_by(|left, right| {
        compare_labels(&left.provider, &right.provider)
            .then_with(|| compare_labels(&left.model, &right.model))
    });

    let mut routines: Vec<RoutineUsage> = by_routine
        .into_iter()
        .map(|(name, totals)| RoutineUsage { name, totals })
        .collect();
    routines.sort_by(|left, right| compare_labels(&left.name, &right.name));

    let mut sessions: Vec<SessionUsage> = by_session
        .into_iter()
        .map(|(session_id, totals)| SessionUsage {
            name: name_for(&session_id),
            session_id,
            totals,
        })
        .collect();
    sessions.sort_by(|left, right| {
        compare_labels(&left.name, &right.name)
            .then_with(|| compare_labels(&left.session_id, &right.session_id))
    });

    let mut session_models: Vec<SessionModelUsage> = by_session_model
        .into_iter()
        .map(
            |((session_id, provider, model), totals)| SessionModelUsage {
                name: name_for(&session_id),
                session_id,
                provider,
                model,
                totals,
            },
        )
        .collect();
    session_models.sort_by(|left, right| {
        compare_labels(&left.name, &right.name)
            .then_with(|| compare_labels(&left.session_id, &right.session_id))
            .then_with(|| compare_labels(&left.provider, &right.provider))
            .then_with(|| compare_labels(&left.model, &right.model))
    });

    let by_origin = UsageOrigin::ALL
        .into_iter()
        .filter_map(|origin| {
            by_origin
                .get(&origin)
                .copied()
                .map(|totals| OriginUsage { origin, totals })
        })
        .collect();

    UsageSummary {
        from,
        to,
        totals,
        by_day,
        by_provider_model: provider_models,
        by_routine: routines,
        by_session: sessions,
        by_session_model: session_models,
        by_origin,
    }
}
