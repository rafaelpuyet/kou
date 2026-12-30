use chrono::{
    DateTime, Local, LocalResult, NaiveDate, NaiveDateTime, SecondsFormat, TimeZone, Utc,
};

/// Resolves a local wall-clock time. Ambiguous times take the earlier instant; a time inside a
/// daylight-saving gap advances with the offset in force before the jump.
pub(crate) fn resolve_local(naive: NaiveDateTime) -> DateTime<Local> {
    match Local.from_local_datetime(&naive) {
        LocalResult::Single(dt) => dt,
        LocalResult::Ambiguous(earliest, _) => earliest,
        LocalResult::None => {
            let probe = naive - chrono::TimeDelta::hours(12);
            if let LocalResult::Single(before) = Local.from_local_datetime(&probe) {
                let offset = before.offset().local_minus_utc() as i64;
                let utc_naive = naive - chrono::TimeDelta::seconds(offset);
                return Local.from_utc_datetime(&utc_naive);
            }
            Local.from_utc_datetime(&naive)
        }
    }
}

pub fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub fn iso_from(dt: DateTime<Local>) -> String {
    dt.with_timezone(&Utc)
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// Tolerant instant parse for `once` schedules and stored timestamps.
pub fn parse_instant(value: &str) -> Option<DateTime<Local>> {
    let value = value.trim();
    if value.is_empty() {
        return None;
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(value) {
        return Some(dt.with_timezone(&Local));
    }
    if let Ok(naive) = NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S%.f") {
        return Some(resolve_local(naive));
    }
    if let Ok(date) = NaiveDate::parse_from_str(value, "%Y-%m-%d") {
        return date
            .and_hms_opt(0, 0, 0)
            .map(|naive| Local.from_utc_datetime(&naive));
    }
    None
}

pub fn parse_iso_millis(value: &str) -> Option<i64> {
    parse_instant(value).map(|dt| dt.timestamp_millis())
}
