//! Calendar dates in the configured timezone.
use chrono::{DateTime, NaiveDate, Utc};

use crate::util::timezone;

pub fn local_date_now() -> NaiveDate {
    timezone::now().date_naive()
}

pub fn local_ymd_now() -> String {
    timezone::now().format("%Y-%m-%d").to_string()
}

/// Journal and activity dates use dd-mm-yyyy.
pub fn local_dmy_now() -> String {
    timezone::now().format("%d-%m-%Y").to_string()
}

pub fn local_ymd_of(instant: DateTime<Utc>) -> String {
    timezone::to_local(instant).format("%Y-%m-%d").to_string()
}
