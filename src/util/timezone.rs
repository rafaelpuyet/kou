//! The configured local time zone used for model-facing dates and stamps.
use std::sync::{Mutex, OnceLock};

use chrono::{
    DateTime, FixedOffset, Local, LocalResult, NaiveDateTime, Offset, TimeDelta, TimeZone, Utc,
};

#[derive(Clone, Copy)]
enum Zone {
    Utc,
    Fixed(FixedOffset),
    Local,
}

static ZONE: OnceLock<Mutex<Zone>> = OnceLock::new();

fn zone() -> std::sync::MutexGuard<'static, Zone> {
    ZONE.get_or_init(|| Mutex::new(Zone::Local))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn parse_offset(name: &str) -> Option<FixedOffset> {
    let (sign, rest) = match name.as_bytes().first()? {
        b'+' => (1, &name[1..]),
        b'-' => (-1, &name[1..]),
        _ => return None,
    };
    let (hours, minutes) = match rest.split_once(':') {
        Some((hours, minutes)) => (hours.parse::<i32>().ok()?, minutes.parse::<i32>().ok()?),
        None if rest.len() == 4 => (rest[..2].parse().ok()?, rest[2..].parse().ok()?),
        None => (rest.parse::<i32>().ok()?, 0),
    };
    if hours > 23 || minutes > 59 {
        return None;
    }
    let seconds = sign * (hours * 3600 + minutes * 60);
    FixedOffset::east_opt(seconds)
}

/// Records the resolved time zone name at startup or composition.
pub fn set_timezone(name: &str) {
    let trimmed = name.trim();
    let parsed = if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("local")
        || trimmed.eq_ignore_ascii_case("system")
    {
        Zone::Local
    } else if trimmed.eq_ignore_ascii_case("utc")
        || trimmed.eq_ignore_ascii_case("gmt")
        || trimmed.eq_ignore_ascii_case("z")
        || trimmed.eq_ignore_ascii_case("etc/utc")
        || trimmed.eq_ignore_ascii_case("etc/gmt")
    {
        Zone::Utc
    } else if let Some(offset) = parse_offset(trimmed) {
        Zone::Fixed(offset)
    } else {
        // Named zones need the system tz database; the host local zone is the closest safe default.
        Zone::Local
    };
    *zone() = parsed;
}

/// Converts an instant to the configured time zone.
pub fn to_local(instant: DateTime<Utc>) -> DateTime<FixedOffset> {
    match *zone() {
        Zone::Utc => instant.with_timezone(&FixedOffset::east_opt(0).expect("utc offset")),
        Zone::Fixed(offset) => instant.with_timezone(&offset),
        Zone::Local => instant.with_timezone(&Local).fixed_offset(),
    }
}

pub fn now() -> DateTime<FixedOffset> {
    to_local(Utc::now())
}

pub fn offset() -> FixedOffset {
    match *zone() {
        Zone::Utc => FixedOffset::east_opt(0).expect("utc offset"),
        Zone::Fixed(offset) => offset,
        Zone::Local => *Local::now().offset(),
    }
}

/// Wall-clock difference between the configured zone and the host zone at `now`.
pub fn shift_for(now: DateTime<Local>) -> TimeDelta {
    let system = now.offset().fix().local_minus_utc();
    let desired = match *zone() {
        Zone::Utc => 0,
        Zone::Fixed(offset) => offset.local_minus_utc(),
        Zone::Local => system,
    };
    TimeDelta::seconds(i64::from(desired - system))
}

pub fn resolve_local(naive: NaiveDateTime) -> DateTime<FixedOffset> {
    match *zone() {
        Zone::Utc => Utc
            .from_utc_datetime(&naive)
            .with_timezone(&FixedOffset::east_opt(0).expect("utc offset")),
        Zone::Fixed(offset) => offset
            .from_local_datetime(&naive)
            .single()
            .unwrap_or_else(|| Utc.from_utc_datetime(&naive).with_timezone(&offset)),
        Zone::Local => match Local.from_local_datetime(&naive) {
            LocalResult::Single(dt) => dt.fixed_offset(),
            LocalResult::Ambiguous(earliest, _) => earliest.fixed_offset(),
            LocalResult::None => {
                let probe = naive - chrono::TimeDelta::hours(12);
                if let LocalResult::Single(before) = Local.from_local_datetime(&probe) {
                    let seconds = before.offset().local_minus_utc() as i64;
                    return Local
                        .from_utc_datetime(&(naive - chrono::TimeDelta::seconds(seconds)))
                        .fixed_offset();
                }
                Local.from_utc_datetime(&naive).fixed_offset()
            }
        },
    }
}
