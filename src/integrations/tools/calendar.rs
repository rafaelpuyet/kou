use chrono::{DateTime, Local, NaiveDate, NaiveDateTime, SecondsFormat, TimeZone, Utc};
use serde_json::{Map, Value};
use url::Url;

use super::super::google::GoogleService;
use super::encode_uri_component;
use super::fetch_json;
use super::text::clip;
use crate::tools::ToolError;

const CALENDAR_DESCRIPTION_LIMIT: usize = 500;
const SEVEN_DAYS_MS: i64 = 7 * 24 * 60 * 60 * 1000;

fn string_field(value: Option<&Value>) -> String {
    value
        .and_then(Value::as_str)
        .map(|text| text.trim().to_owned())
        .unwrap_or_default()
}

fn parse_iso_time(value: &str) -> Option<i64> {
    if value.len() == 10
        && let Ok(date) = NaiveDate::parse_from_str(value, "%Y-%m-%d")
    {
        let midnight = date.and_hms_opt(0, 0, 0)?;
        return Local
            .from_local_datetime(&midnight)
            .earliest()
            .map(|local| local.timestamp_millis());
    }
    if let Ok(parsed) = DateTime::parse_from_rfc3339(value) {
        return Some(parsed.timestamp_millis());
    }
    for format in [
        "%Y-%m-%dT%H:%M:%S%.f",
        "%Y-%m-%dT%H:%M",
        "%Y-%m-%d %H:%M:%S%.f",
        "%Y-%m-%d %H:%M",
    ] {
        if let Ok(naive) = NaiveDateTime::parse_from_str(value, format) {
            return Local
                .from_local_datetime(&naive)
                .earliest()
                .map(|local| local.timestamp_millis());
        }
    }
    None
}

fn parse_time(raw: Option<&str>, name: &str) -> Result<Option<i64>, ToolError> {
    let value = raw.unwrap_or("").trim();
    if value.is_empty() {
        return Ok(None);
    }
    parse_iso_time(value)
        .map(Some)
        .ok_or_else(|| ToolError::Failed(format!("calendar {name} must be a valid ISO 8601 date")))
}

fn iso_string(ms: i64) -> Result<String, ToolError> {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .map(|time| time.to_rfc3339_opts(SecondsFormat::Millis, true))
        .ok_or_else(|| ToolError::Failed("calendar time is out of range".to_owned()))
}

pub(super) async fn events(
    google: &GoogleService,
    time_min: Option<&str>,
    time_max: Option<&str>,
    calendar_id: &str,
    max_results: Option<i64>,
) -> Result<Value, ToolError> {
    let now = google.now();
    let min_provided = parse_time(time_min, "timeMin")?;
    let max_provided = parse_time(time_max, "timeMax")?;
    let time_min_ms = min_provided.unwrap_or(now);
    let time_max_ms = max_provided.unwrap_or(time_min_ms + SEVEN_DAYS_MS);
    if time_max_ms <= time_min_ms {
        return Err(ToolError::Failed(
            "calendar timeMax must be after timeMin".to_owned(),
        ));
    }
    let calendar_id = {
        let trimmed = calendar_id.trim();
        if trimmed.is_empty() {
            "primary"
        } else {
            trimmed
        }
    };
    let requested = max_results.unwrap_or(20);
    if !(1..=50).contains(&requested) {
        return Err(ToolError::Failed(
            "calendar maxResults must be an integer between 1 and 50".to_owned(),
        ));
    }
    let mut url = Url::parse(&format!(
        "{}/calendars/{}/events",
        google.calendar_base_url(),
        encode_uri_component(calendar_id)
    ))
    .map_err(|error| ToolError::Failed(error.to_string()))?;
    url.query_pairs_mut()
        .append_pair("timeMin", &iso_string(time_min_ms)?)
        .append_pair("timeMax", &iso_string(time_max_ms)?)
        .append_pair("singleEvents", "true")
        .append_pair("orderBy", "startTime")
        .append_pair("maxResults", &requested.to_string());
    let data = fetch_json(google, url.as_str(), "Google Calendar").await?;
    let items = data
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut events = Vec::new();
    for raw in items {
        let Some(item) = raw.as_object() else {
            continue;
        };
        let id = string_field(item.get("id"));
        if id.is_empty() {
            continue;
        }
        let mut event = Map::new();
        event.insert("id".to_owned(), Value::String(id));
        let summary = string_field(item.get("summary"));
        if !summary.is_empty() {
            event.insert("summary".to_owned(), Value::String(summary));
        }
        let start = item.get("start").and_then(Value::as_object);
        let start_value = start
            .map(|start| {
                let date_time = string_field(start.get("dateTime"));
                if date_time.is_empty() {
                    string_field(start.get("date"))
                } else {
                    date_time
                }
            })
            .unwrap_or_default();
        if !start_value.is_empty() {
            event.insert("start".to_owned(), Value::String(start_value));
        }
        let end = item.get("end").and_then(Value::as_object);
        let end_value = end
            .map(|end| {
                let date_time = string_field(end.get("dateTime"));
                if date_time.is_empty() {
                    string_field(end.get("date"))
                } else {
                    date_time
                }
            })
            .unwrap_or_default();
        if !end_value.is_empty() {
            event.insert("end".to_owned(), Value::String(end_value));
        }
        let location = string_field(item.get("location"));
        if !location.is_empty() {
            event.insert("location".to_owned(), Value::String(location));
        }
        let description = string_field(item.get("description"));
        if !description.is_empty() {
            event.insert(
                "description".to_owned(),
                Value::String(clip(&description, CALENDAR_DESCRIPTION_LIMIT).0),
            );
        }
        if let Some(attendees) = item.get("attendees").and_then(Value::as_array) {
            event.insert(
                "attendees".to_owned(),
                Value::Number(serde_json::Number::from(attendees.len())),
            );
        }
        events.push(Value::Object(event));
    }
    let mut output = Map::new();
    output.insert("events".to_owned(), Value::Array(events));
    if !string_field(data.get("nextPageToken")).is_empty() {
        output.insert("truncated".to_owned(), Value::Bool(true));
    }
    Ok(Value::Object(output))
}
