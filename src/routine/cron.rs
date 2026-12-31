use std::collections::BTreeSet;

use chrono::{DateTime, Datelike, Duration, Local, NaiveDate, NaiveDateTime, Timelike};

use super::time::resolve_local;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct CronError(pub String);

const MAX_SEARCH_DAYS: i64 = 366 * 12;

/// A 5-field cron expression: minute hour day-of-month month day-of-week.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CronExpression {
    minutes: Vec<u32>,
    hours: Vec<u32>,
    days_of_month: Vec<u32>,
    months: Vec<u32>,
    days_of_week: Vec<u32>,
    dom_restricted: bool,
    dow_restricted: bool,
}

impl CronExpression {
    pub fn parse(expr: &str) -> Result<Self, CronError> {
        let fields: Vec<&str> = expr.split_whitespace().collect();
        if fields.len() != 5 {
            return Err(CronError(format!(
                "cron expression must have 5 fields: \"{expr}\""
            )));
        }
        let minutes = parse_field(fields[0], 0, 59, "minute")?;
        let hours = parse_field(fields[1], 0, 23, "hour")?;
        let days_of_month = parse_field(fields[2], 1, 31, "day of month")?;
        let months = parse_field(fields[3], 1, 12, "month")?;
        let raw_dow = parse_field(fields[4], 0, 7, "day of week")?;
        let days_of_week: Vec<u32> = raw_dow
            .into_iter()
            .map(|value| if value == 7 { 0 } else { value })
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        Ok(Self {
            minutes,
            hours,
            days_of_month,
            months,
            days_of_week,
            dom_restricted: fields[2] != "*",
            dow_restricted: fields[4] != "*",
        })
    }

    pub fn matches(&self, date: &DateTime<Local>) -> bool {
        self.matches_naive(date.naive_local())
    }

    pub(crate) fn matches_naive(&self, date: NaiveDateTime) -> bool {
        self.minutes.contains(&date.minute())
            && self.hours.contains(&date.hour())
            && self.months.contains(&date.month())
            && self.matches_day(date.date())
    }

    fn matches_day(&self, date: NaiveDate) -> bool {
        let dom = self.days_of_month.contains(&date.day());
        let dow = self
            .days_of_week
            .contains(&date.weekday().num_days_from_sunday());
        match (self.dom_restricted, self.dow_restricted) {
            (true, true) => dom || dow,
            (true, false) => dom,
            (false, true) => dow,
            (false, false) => true,
        }
    }

    /// Next matching minute strictly after `from`.
    pub fn next_after(&self, from: &DateTime<Local>) -> Result<DateTime<Local>, CronError> {
        let floor = from
            .naive_local()
            .with_second(0)
            .and_then(|value| value.with_nanosecond(0))
            .unwrap_or_else(|| from.naive_local());
        let start = floor + Duration::minutes(1);
        let start_date = start.date();
        for offset in 0..=MAX_SEARCH_DAYS {
            let Some(date) = start_date.checked_add_signed(Duration::days(offset)) else {
                break;
            };
            if !self.months.contains(&date.month()) || !self.matches_day(date) {
                continue;
            }
            for &hour in &self.hours {
                for &minute in &self.minutes {
                    let Some(naive) = date.and_hms_opt(hour, minute, 0) else {
                        continue;
                    };
                    if naive < start {
                        continue;
                    }
                    let resolved = resolve_local(naive);
                    if resolved > *from {
                        return Ok(resolved);
                    }
                }
            }
        }
        Err(CronError("cron expression has no upcoming run".to_owned()))
    }

    /// Latest matching minute strictly before `from`.
    pub fn previous_before(&self, from: &DateTime<Local>) -> Result<DateTime<Local>, CronError> {
        let floor = from
            .naive_local()
            .with_second(0)
            .and_then(|value| value.with_nanosecond(0))
            .unwrap_or_else(|| from.naive_local());
        let mut candidate = floor;
        while resolve_local(candidate) >= *from {
            candidate -= Duration::minutes(1);
        }
        let start_date = candidate.date();
        for offset in 0..=MAX_SEARCH_DAYS {
            let Some(date) = start_date.checked_sub_signed(Duration::days(offset)) else {
                break;
            };
            if !self.months.contains(&date.month()) || !self.matches_day(date) {
                continue;
            }
            for &hour in self.hours.iter().rev() {
                for &minute in self.minutes.iter().rev() {
                    let Some(naive) = date.and_hms_opt(hour, minute, 0) else {
                        continue;
                    };
                    if naive > candidate {
                        continue;
                    }
                    let resolved = resolve_local(naive);
                    if resolved < *from {
                        return Ok(resolved);
                    }
                }
            }
        }
        Err(CronError("cron expression has no previous run".to_owned()))
    }
}

fn parse_value(text: &str, min: u32, max: u32, field: &str) -> Result<u32, CronError> {
    if text.is_empty() || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(CronError(format!("invalid cron {field} value: \"{text}\"")));
    }
    let value: u32 = text
        .parse()
        .map_err(|_| CronError(format!("invalid cron {field} value: \"{text}\"")))?;
    if value < min || value > max {
        return Err(CronError(format!(
            "cron {field} value {value} is out of range {min}-{max}"
        )));
    }
    Ok(value)
}

fn parse_field(raw: &str, min: u32, max: u32, field: &str) -> Result<Vec<u32>, CronError> {
    if raw.is_empty() {
        return Err(CronError(format!("empty cron {field} field")));
    }
    let mut values = BTreeSet::new();
    for item in raw.split(',') {
        if item.is_empty() {
            return Err(CronError(format!("empty list item in cron {field} field")));
        }
        let (base, step) = match item.split_once('/') {
            Some((base, step_text)) => {
                if step_text.is_empty() || step_text.contains('/') {
                    return Err(CronError(format!(
                        "invalid cron {field} step: \"{step_text}\""
                    )));
                }
                if !step_text.bytes().all(|byte| byte.is_ascii_digit()) {
                    return Err(CronError(format!(
                        "invalid cron {field} step: \"{step_text}\""
                    )));
                }
                let step: u32 = step_text.parse().map_err(|_| {
                    CronError(format!("invalid cron {field} step: \"{step_text}\""))
                })?;
                if step == 0 {
                    return Err(CronError(format!(
                        "cron {field} step must be greater than 0"
                    )));
                }
                (base, Some(step))
            }
            None => (item, None),
        };
        if base.is_empty() {
            return Err(CronError(format!("empty cron {field} value")));
        }
        let (start, end) = if base == "*" {
            (min, max)
        } else if let Some((left, right)) = base.split_once('-') {
            let start = parse_value(left, min, max, field)?;
            let end = parse_value(right, min, max, field)?;
            if start > end {
                return Err(CronError(format!(
                    "cron {field} range {left}-{right} is reversed"
                )));
            }
            (start, end)
        } else {
            let value = parse_value(base, min, max, field)?;
            if step.is_some() {
                (value, max)
            } else {
                (value, value)
            }
        };
        let step = step.unwrap_or(1);
        let mut value = start;
        while value <= end {
            values.insert(value);
            let Some(next) = value.checked_add(step) else {
                break;
            };
            value = next;
        }
    }
    if values.is_empty() {
        return Err(CronError(format!("empty cron {field} field")));
    }
    Ok(values.into_iter().collect())
}
