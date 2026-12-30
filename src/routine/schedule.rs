use chrono::{DateTime, Datelike, Days, Duration, Local, Timelike};
use serde::Deserialize;

use super::RoutineError;
use super::cron::CronExpression;
use super::time::{parse_instant, resolve_local};

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Schedule {
    Interval {
        #[serde(deserialize_with = "deserialize_interval_ms")]
        ms: i64,
    },
    Hourly {
        minute: u32,
    },
    Daily {
        hour: u32,
        minute: u32,
    },
    Weekly {
        #[serde(rename = "dayOfWeek")]
        day_of_week: u32,
        hour: u32,
        minute: u32,
    },
    Cron {
        expr: String,
    },
    Once {
        #[serde(rename = "runAt")]
        run_at: String,
    },
    Events,
}

fn deserialize_interval_ms<'de, D>(deserializer: D) -> Result<i64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = serde_json::Value::deserialize(deserializer)?;
    let number = value
        .as_f64()
        .ok_or_else(|| serde::de::Error::custom("interval ms must be a number"))?;
    if !number.is_finite() || number < i64::MIN as f64 || number > i64::MAX as f64 {
        return Err(serde::de::Error::custom("interval ms is out of range"));
    }
    Ok(number.floor() as i64)
}

fn invalid(message: impl Into<String>) -> RoutineError {
    RoutineError::Invalid(message.into())
}

fn floor_naive(from: DateTime<Local>) -> chrono::NaiveDateTime {
    from.naive_local()
        .with_second(0)
        .and_then(|value| value.with_nanosecond(0))
        .unwrap_or_else(|| from.naive_local())
}

pub fn next_run_at(
    schedule: &Schedule,
    from: DateTime<Local>,
) -> Result<Option<DateTime<Local>>, RoutineError> {
    if matches!(schedule, Schedule::Once { .. }) {
        return next_run_at_raw(schedule, from);
    }
    let shift = crate::util::timezone::shift_for(from);
    Ok(next_run_at_raw(schedule, from + shift)?.map(|at| at - shift))
}

fn next_run_at_raw(
    schedule: &Schedule,
    from: DateTime<Local>,
) -> Result<Option<DateTime<Local>>, RoutineError> {
    match schedule {
        Schedule::Events => Ok(None),
        Schedule::Once { run_at } => {
            Ok(Some(parse_instant(run_at).ok_or_else(|| {
                invalid("once runAt must be an ISO timestamp")
            })?))
        }
        Schedule::Interval { ms } => {
            if *ms <= 0 {
                return Err(invalid("interval ms must be > 0"));
            }
            from.checked_add_signed(Duration::milliseconds(*ms))
                .map(Some)
                .ok_or_else(|| invalid("interval overflows the calendar"))
        }
        Schedule::Hourly { minute } => {
            let minute = (*minute).min(59);
            let mut naive = floor_naive(from)
                .with_minute(minute)
                .ok_or_else(|| invalid("invalid hourly minute"))?;
            let mut candidate = resolve_local(naive);
            while candidate <= from {
                naive += Duration::hours(1);
                candidate = resolve_local(naive);
            }
            Ok(Some(candidate))
        }
        Schedule::Daily { hour, minute } => {
            let hour = (*hour).min(23);
            let minute = (*minute).min(59);
            let mut date = from.date_naive();
            loop {
                if let Some(naive) = date.and_hms_opt(hour, minute, 0) {
                    let candidate = resolve_local(naive);
                    if candidate > from {
                        return Ok(Some(candidate));
                    }
                }
                date = date
                    .checked_add_days(Days::new(1))
                    .ok_or_else(|| invalid("daily schedule overflows the calendar"))?;
            }
        }
        Schedule::Weekly {
            day_of_week,
            hour,
            minute,
        } => {
            let target = (*day_of_week).min(6);
            let hour = (*hour).min(23);
            let minute = (*minute).min(59);
            let current = from.date_naive().weekday().num_days_from_sunday();
            let diff = (target + 7 - current) % 7;
            let mut date = from
                .date_naive()
                .checked_add_days(Days::new(u64::from(diff)))
                .ok_or_else(|| invalid("weekly schedule overflows the calendar"))?;
            loop {
                if let Some(naive) = date.and_hms_opt(hour, minute, 0) {
                    let candidate = resolve_local(naive);
                    if candidate > from {
                        return Ok(Some(candidate));
                    }
                }
                date = date
                    .checked_add_days(Days::new(7))
                    .ok_or_else(|| invalid("weekly schedule overflows the calendar"))?;
            }
        }
        Schedule::Cron { expr } => Ok(Some(CronExpression::parse(expr)?.next_after(&from)?)),
    }
}

pub fn previous_run_at(
    schedule: &Schedule,
    now: DateTime<Local>,
) -> Result<Option<DateTime<Local>>, RoutineError> {
    if matches!(schedule, Schedule::Once { .. }) {
        return previous_run_at_raw(schedule, now);
    }
    let shift = crate::util::timezone::shift_for(now);
    Ok(previous_run_at_raw(schedule, now + shift)?.map(|at| at - shift))
}

fn previous_run_at_raw(
    schedule: &Schedule,
    now: DateTime<Local>,
) -> Result<Option<DateTime<Local>>, RoutineError> {
    match schedule {
        Schedule::Events | Schedule::Interval { .. } => Ok(None),
        Schedule::Once { run_at } => {
            Ok(Some(parse_instant(run_at).ok_or_else(|| {
                invalid("once runAt must be an ISO timestamp")
            })?))
        }
        Schedule::Hourly { minute } => {
            let minute = (*minute).min(59);
            let mut naive = floor_naive(now)
                .with_minute(minute)
                .ok_or_else(|| invalid("invalid hourly minute"))?;
            let mut candidate = resolve_local(naive);
            while candidate > now {
                naive -= Duration::hours(1);
                candidate = resolve_local(naive);
            }
            Ok(Some(candidate))
        }
        Schedule::Daily { hour, minute } => {
            let hour = (*hour).min(23);
            let minute = (*minute).min(59);
            let mut date = now.date_naive();
            loop {
                if let Some(naive) = date.and_hms_opt(hour, minute, 0) {
                    let candidate = resolve_local(naive);
                    if candidate <= now {
                        return Ok(Some(candidate));
                    }
                }
                date = date
                    .checked_sub_days(Days::new(1))
                    .ok_or_else(|| invalid("daily schedule overflows the calendar"))?;
            }
        }
        Schedule::Weekly {
            day_of_week,
            hour,
            minute,
        } => {
            let target = (*day_of_week).min(6);
            let hour = (*hour).min(23);
            let minute = (*minute).min(59);
            let current = now.date_naive().weekday().num_days_from_sunday();
            let diff = (current + 7 - target) % 7;
            let mut date = now
                .date_naive()
                .checked_sub_days(Days::new(u64::from(diff)))
                .ok_or_else(|| invalid("weekly schedule overflows the calendar"))?;
            loop {
                if let Some(naive) = date.and_hms_opt(hour, minute, 0) {
                    let candidate = resolve_local(naive);
                    if candidate <= now {
                        return Ok(Some(candidate));
                    }
                }
                date = date
                    .checked_sub_days(Days::new(7))
                    .ok_or_else(|| invalid("weekly schedule overflows the calendar"))?;
            }
        }
        Schedule::Cron { expr } => {
            let expression = CronExpression::parse(expr)?;
            let truncated = floor_naive(now);
            if expression.matches_naive(truncated) {
                let resolved = resolve_local(truncated);
                if resolved <= now {
                    return Ok(Some(resolved));
                }
            }
            Ok(Some(expression.previous_before(&now)?))
        }
    }
}

pub fn compute_next_run_at(schedule: &Schedule, from: DateTime<Local>) -> Option<DateTime<Local>> {
    next_run_at(schedule, from).ok().flatten()
}

pub fn compute_previous_run_at(
    schedule: &Schedule,
    now: DateTime<Local>,
) -> Option<DateTime<Local>> {
    previous_run_at(schedule, now).ok().flatten()
}

const WEEKDAYS: [&str; 7] = [
    "sunday",
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
];

pub fn describe_schedule(schedule: &Schedule) -> String {
    match schedule {
        Schedule::Interval { ms } => {
            let minutes = (*ms as f64 / 60_000.0).round() as i64;
            if minutes >= 60 && minutes % 60 == 0 {
                format!("every {} h", minutes / 60)
            } else {
                format!("every {minutes} min")
            }
        }
        Schedule::Hourly { minute } => format!("hourly at minute {minute:02}"),
        Schedule::Daily { hour, minute } => format!("every day {hour:02}:{minute:02}"),
        Schedule::Weekly {
            day_of_week,
            hour,
            minute,
        } => {
            let day = WEEKDAYS.get(*day_of_week as usize).copied().unwrap_or("?");
            format!("{day} {hour:02}:{minute:02}")
        }
        Schedule::Cron { expr } => expr.clone(),
        Schedule::Events => "on event".to_owned(),
        Schedule::Once { run_at } => {
            let Some(at) = parse_instant(run_at) else {
                return "once".to_owned();
            };
            let day = at.day();
            let month = at.month();
            format!(
                "once, {day:02}/{month:02} {:02}:{:02}",
                at.hour(),
                at.minute()
            )
        }
    }
}
