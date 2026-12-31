mod calendar;
mod gmail;
mod text;

use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::{Map, Value, json};

use super::google::{GoogleIntegrationError, GoogleService};
use super::http::json_object;

use crate::tools::{Tool, ToolError, ToolOutput};

fn encode_uri_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.as_bytes() {
        if byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            )
        {
            out.push(*byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

pub(super) async fn fetch_json(
    google: &GoogleService,
    url: &str,
    service: &str,
) -> Result<Map<String, Value>, ToolError> {
    let response = google
        .api_fetch(url)
        .await
        .map_err(|error: GoogleIntegrationError| ToolError::Failed(error.0))?;
    if !(200..300).contains(&response.status) {
        return Err(ToolError::Failed(google_http_error(
            service,
            response.status,
        )));
    }
    json_object(&response.body)
        .map_err(|_| ToolError::Failed(format!("{service} returned an unreadable response.")))
}

fn google_http_error(service: &str, status: u16) -> String {
    match status {
        401 => "The Google account is not authorized (401). Connect it again from Integrations."
            .to_owned(),
        403 => format!("Google denied access to {service} (403). Check the account permissions."),
        429 => "Google rate limit reached (429). Try again later.".to_owned(),
        404 => format!("{service} request was not found (404)."),
        other => format!("{service} request failed ({other})."),
    }
}

fn optional_string(args: &Value, key: &str) -> Result<Option<String>, ToolError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(ToolError::Failed(format!("{key} must be a string"))),
    }
}

fn optional_integer(args: &Value, key: &str, message: &str) -> Result<Option<i64>, ToolError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value
            .as_i64()
            .map(Some)
            .ok_or_else(|| ToolError::Failed(message.to_owned())),
    }
}

const GMAIL_DESCRIPTION: &str = "Read-only Gmail access for the connected Google account. `search` finds messages by Gmail \
     query and returns headers and snippets; `read` returns one message's headers and plain-text \
     body (or text extracted from HTML), truncated to 8000 characters. It never sends, deletes or changes mail.";

const CALENDAR_DESCRIPTION: &str = "Read-only Google Calendar access for the connected Google account. `events` lists events in \
     a time range (default now to seven days ahead) with summary, start, end, location, a truncated \
     description and attendee count; `truncated` means more events exist in the range. It never creates, edits or deletes events.";

fn gmail_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "action": {
                "type": "string",
                "enum": ["search", "read"],
                "description": "search: find messages. read: open one message."
            },
            "query": {
                "type": "string",
                "description": "search: Gmail search query. `q` is an alias."
            },
            "q": {
                "type": "string",
                "description": "search: alias of query."
            },
            "maxResults": {
                "type": "integer",
                "minimum": 1,
                "maximum": 20,
                "description": "search: 1..20, default 10."
            },
            "id": {
                "type": "string",
                "description": "read: message id."
            }
        },
        "required": ["action"],
        "additionalProperties": false
    })
}

fn calendar_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "action": {
                "type": "string",
                "enum": ["events"],
                "description": "events: list calendar events (default)."
            },
            "timeMin": {
                "type": "string",
                "description": "events: ISO 8601 start. A bare date is local midnight. Default now."
            },
            "timeMax": {
                "type": "string",
                "description": "events: ISO 8601 end, exclusive. Default seven days after start."
            },
            "calendarId": {
                "type": "string",
                "description": "events: calendar id. Default primary."
            },
            "maxResults": {
                "type": "integer",
                "minimum": 1,
                "maximum": 50,
                "description": "events: 1..50, default 20."
            }
        },
        "additionalProperties": false
    })
}

async fn run_gmail(google: &GoogleService, args: &Value) -> Result<Value, ToolError> {
    let action = args
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or_default();
    match action {
        "search" => {
            let query = match optional_string(args, "query")? {
                Some(query) => query,
                None => optional_string(args, "q")?.unwrap_or_default(),
            };
            let query = query.trim();
            if query.is_empty() {
                return Err(ToolError::Failed(
                    "gmail search requires a non-empty query".to_owned(),
                ));
            }
            let max_results = optional_integer(
                args,
                "maxResults",
                "gmail maxResults must be an integer between 1 and 20",
            )?
            .unwrap_or(10);
            if !(1..=20).contains(&max_results) {
                return Err(ToolError::Failed(
                    "gmail maxResults must be an integer between 1 and 20".to_owned(),
                ));
            }
            gmail::search(google, query, max_results as usize).await
        }
        "read" => {
            let id = optional_string(args, "id")?.unwrap_or_default();
            let id = id.trim();
            if id.is_empty() {
                return Err(ToolError::Failed(
                    "gmail read requires a message id".to_owned(),
                ));
            }
            gmail::read(google, id).await
        }
        other => Err(ToolError::Failed(format!("unknown action: {other}"))),
    }
}

async fn run_calendar(google: &GoogleService, args: &Value) -> Result<Value, ToolError> {
    let action = optional_string(args, "action")?.unwrap_or_else(|| "events".to_owned());
    if action != "events" {
        return Err(ToolError::Failed(format!("unknown action: {action}")));
    }
    let time_min = optional_string(args, "timeMin")?;
    let time_max = optional_string(args, "timeMax")?;
    let calendar_id = optional_string(args, "calendarId")?.unwrap_or_default();
    let max_results = optional_integer(
        args,
        "maxResults",
        "calendar maxResults must be an integer between 1 and 50",
    )?;
    calendar::events(
        google,
        time_min.as_deref(),
        time_max.as_deref(),
        &calendar_id,
        max_results,
    )
    .await
}

fn serialized(value: Value) -> Result<ToolOutput, ToolError> {
    let content =
        serde_json::to_string(&value).map_err(|error| ToolError::Failed(error.to_string()))?;
    Ok(ToolOutput::text(content))
}

struct GmailTool {
    google: Arc<GoogleService>,
}

impl Tool for GmailTool {
    fn name(&self) -> &str {
        "gmail"
    }

    fn description(&self) -> String {
        GMAIL_DESCRIPTION.to_owned()
    }

    fn parameters(&self) -> Value {
        gmail_schema()
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let result = run_gmail(&self.google, &args).await?;
            serialized(result)
        })
    }
}

struct CalendarTool {
    google: Arc<GoogleService>,
}

impl Tool for CalendarTool {
    fn name(&self) -> &str {
        "calendar"
    }

    fn description(&self) -> String {
        CALENDAR_DESCRIPTION.to_owned()
    }

    fn parameters(&self) -> Value {
        calendar_schema()
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let result = run_calendar(&self.google, &args).await?;
            serialized(result)
        })
    }
}

/// The read-only tools registered whenever the Google service exists.
pub fn create_google_tools(google: Arc<GoogleService>) -> Vec<Arc<dyn Tool>> {
    vec![
        Arc::new(GmailTool {
            google: google.clone(),
        }),
        Arc::new(CalendarTool { google }),
    ]
}
