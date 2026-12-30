use std::path::Path;
use std::sync::{LazyLock, Mutex, MutexGuard};

use chrono::{DateTime, NaiveDate, SecondsFormat, Utc};
use regex::Regex;
use serde_json::{Value, json};

use crate::record::{get_record, parse_record_ref, resolve_todo_record_refs};
use crate::tools::params::{opt_bool, opt_string};
use crate::tools::registry::ToolError;

use super::format::{append_close, append_line, context_line};
use super::reservation::{busy_if_reserved_by_other, reserve};
use super::scope::{append_notice, bound_session, default_session};
use super::store::{TodoItem, list_todo_items, load_todo_items, save_todo_items};
use super::tool::TodoTool;

static LOCK: Mutex<()> = Mutex::new(());
static ISO_TIMESTAMP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2})$")
        .expect("iso timestamp regex")
});

fn lock() -> MutexGuard<'static, ()> {
    LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn action_of(args: &Value) -> Result<String, ToolError> {
    match args.get("action") {
        None | Some(Value::Null) => Ok("list".to_owned()),
        Some(Value::String(action)) => Ok(action.clone()),
        Some(_) => Err(ToolError::Failed("action must be a string".to_owned())),
    }
}

fn parse_iso_ms(value: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|parsed| parsed.timestamp_millis())
}

fn format_ms(ms: i64) -> String {
    DateTime::from_timestamp_millis(ms)
        .unwrap_or_else(Utc::now)
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn monotonic_updated_at(previous: &str, now: &str) -> String {
    match (parse_iso_ms(previous), parse_iso_ms(now)) {
        (Some(previous), Some(current)) if current <= previous => format_ms(previous + 1),
        _ => now.to_owned(),
    }
}

fn valid_next_check(value: &str) -> bool {
    let Some(captures) = ISO_TIMESTAMP.captures(value.trim()) else {
        return false;
    };
    let number = |index: usize| -> u32 {
        captures
            .get(index)
            .and_then(|capture| capture.as_str().parse().ok())
            .unwrap_or(0)
    };
    if NaiveDate::from_ymd_opt(number(1) as i32, number(2), number(3)).is_none() {
        return false;
    }
    if number(4) > 23 || number(5) > 59 || number(6) > 59 {
        return false;
    }
    let Some(zone) = captures.get(8).map(|capture| capture.as_str()) else {
        return false;
    };
    if zone == "Z" {
        return true;
    }
    let zone_hours: u32 = zone
        .get(1..3)
        .and_then(|part| part.parse().ok())
        .unwrap_or(99);
    let zone_minutes: u32 = zone
        .get(4..6)
        .and_then(|part| part.parse().ok())
        .unwrap_or(99);
    zone_hours <= 23 && zone_minutes <= 59
}

fn next_check_value(raw: &str) -> Result<Option<String>, String> {
    let value = raw.trim();
    if value.is_empty() {
        return Ok(None);
    }
    if !valid_next_check(value) {
        return Err("nextCheckAt must be an ISO date-time with a timezone".to_owned());
    }
    Ok(Some(value.to_owned()))
}

fn resolve_record(data_dir: &Path, value: &str) -> Result<String, String> {
    parse_record_ref(value).map_err(|error| error.to_string())?;
    match get_record(data_dir, value, false).map_err(|error| error.to_string())? {
        Some(detail) => Ok(detail.record.record_ref),
        None => Err(format!("record not found: {value}")),
    }
}

fn with_resolved_records(data_dir: &Path, items: &[TodoItem]) -> Result<Vec<TodoItem>, ToolError> {
    let refs: Vec<String> = items
        .iter()
        .filter_map(|item| item.record.clone())
        .collect();
    if refs.is_empty() {
        return Ok(items.to_vec());
    }
    let resolved = resolve_todo_record_refs(data_dir, &refs)
        .map_err(|error| ToolError::Failed(error.to_string()))?;
    Ok(items
        .iter()
        .map(|item| {
            let mut current = item.clone();
            if let Some(record) = &item.record {
                current.record = Some(
                    resolved
                        .get(record)
                        .cloned()
                        .unwrap_or_else(|| record.clone()),
                );
            }
            current
        })
        .collect())
}

fn error(message: impl Into<String>) -> Value {
    json!({"error": message.into()})
}

impl TodoTool {
    fn list_action(&self, args: &Value) -> Result<Value, ToolError> {
        let store = load_todo_items(&self.data_dir).map_err(fail)?;
        let due = opt_string(args, "due")?;
        let listed = list_todo_items(&store.items, due.as_deref());
        let items = with_resolved_records(&self.data_dir, &listed)?;
        Ok(json!({"total": items.len(), "items": items}))
    }

    fn add_action(&self, args: &Value) -> Result<Value, ToolError> {
        let mut store = load_todo_items(&self.data_dir).map_err(fail)?;
        let title = opt_string(args, "title")?
            .unwrap_or_default()
            .trim()
            .to_owned();
        if title.is_empty() {
            return Ok(error("missing title"));
        }
        let record = match opt_string(args, "record")? {
            Some(value) if !value.trim().is_empty() => {
                match resolve_record(&self.data_dir, value.trim()) {
                    Ok(resolved) => Some(resolved),
                    Err(message) => return Ok(error(message)),
                }
            }
            _ => None,
        };
        let next_check = match opt_string(args, "nextCheckAt")? {
            None => None,
            Some(raw) => match next_check_value(&raw) {
                Ok(value) => value,
                Err(message) => return Ok(error(message)),
            },
        };
        let now = (self.now)();
        let id = format!("t-{}", store.next_id);
        let item = TodoItem {
            id: id.clone(),
            title,
            content: opt_string(args, "content")?.map(|value| value.trim().to_owned()),
            context: opt_string(args, "context")?
                .filter(|value| !value.trim().is_empty())
                .map(|value| context_line(&now, &value)),
            due: opt_string(args, "due")?.map(|value| value.trim().to_owned()),
            next_check_at: next_check,
            session_id: Some(bound_session(&self.data_dir)),
            record,
            created_at: now.clone(),
            updated_at: now,
        };
        store.items.push(item.clone());
        store.next_id += 1;
        save_todo_items(&self.data_dir, &store).map_err(fail)?;
        append_notice(&self.data_dir, "created", &item, &item.created_at);
        Ok(json!({"ok": true, "created": id, "item": item}))
    }

    fn get_action(&self, args: &Value) -> Result<Value, ToolError> {
        let store = load_todo_items(&self.data_dir).map_err(fail)?;
        let Some(id) = opt_string(args, "id")? else {
            return Ok(error("missing id"));
        };
        let Some(item) = store.items.iter().find(|item| item.id == id).cloned() else {
            return Ok(error(format!("item not found: {id}")));
        };
        if opt_bool(args, "reserve")? == Some(true)
            && let Err(value) = reserve(&self.data_dir, &id)
        {
            return Ok(value);
        }
        let item = with_resolved_records(&self.data_dir, &[item])?
            .into_iter()
            .next()
            .expect("one resolved item");
        let Some(record_ref) = item.record.clone() else {
            return Ok(json!({"ok": true, "item": item}));
        };
        let record = get_record(&self.data_dir, &record_ref, false).map_err(fail)?;
        let mut output = json!({"ok": true, "item": item});
        match record {
            Some(detail) => output["record"] = serde_json::to_value(detail).map_err(fail)?,
            None => output["record_missing"] = json!(record_ref),
        }
        Ok(output)
    }

    fn update_or_delete(&self, args: &Value, action: &str) -> Result<Value, ToolError> {
        let mut store = load_todo_items(&self.data_dir).map_err(fail)?;
        let Some(id) = opt_string(args, "id")? else {
            return Ok(error("missing id"));
        };
        let Some(index) = store.items.iter().position(|item| item.id == id) else {
            return Ok(error(format!("item not found: {id}")));
        };
        if let Some(value) = busy_if_reserved_by_other(&self.data_dir, &id) {
            return Ok(value);
        }
        let current = store.items[index].clone();
        if let Some(expected) = opt_string(args, "expectedUpdatedAt")?
            && current.updated_at != expected
        {
            return Ok(error(
                "Read the current item again. It changed since the supplied updatedAt.",
            ));
        }
        if action == "delete" {
            let resolution = opt_string(args, "resolution")?
                .unwrap_or_default()
                .trim()
                .to_owned();
            if resolution.is_empty() {
                return Ok(error("a close needs a resolution"));
            }
            let now = (self.now)();
            if let Err(io_error) = append_close(&self.data_dir, &current, &resolution, &now) {
                return Ok(error(format!(
                    "could not write the close record: {io_error}"
                )));
            }
            store.items.remove(index);
            save_todo_items(&self.data_dir, &store).map_err(fail)?;
            let context_added = append_notice(&self.data_dir, "closed", &current, &now);
            return Ok(json!({
                "ok": true,
                "deleted": id,
                "title": current.title,
                "resolution": resolution,
                "closed_logged": true,
                "context_added": context_added,
            }));
        }
        let now = (self.now)();
        let mut item = current;
        if let Some(title) = opt_string(args, "title")? {
            let title = title.trim().to_owned();
            if title.is_empty() {
                return Ok(error("missing title"));
            }
            item.title = title;
        }
        if let Some(content) = opt_string(args, "content")? {
            item.content = if content.trim().is_empty() {
                None
            } else {
                Some(content.trim().to_owned())
            };
        }
        if let Some(context) = opt_string(args, "context")?
            && !context.trim().is_empty()
        {
            item.context = append_line(item.context.as_deref(), &context_line(&now, &context));
        }
        if let Some(due) = opt_string(args, "due")? {
            item.due = if due.trim().is_empty() {
                None
            } else {
                Some(due.trim().to_owned())
            };
        }
        if let Some(raw) = opt_string(args, "nextCheckAt")? {
            match next_check_value(&raw) {
                Ok(value) => item.next_check_at = value,
                Err(message) => return Ok(error(message)),
            }
        }
        if item
            .session_id
            .as_deref()
            .is_none_or(|value| value.trim().is_empty())
        {
            item.session_id = Some(default_session(&self.data_dir));
        }
        if let Some(record) = opt_string(args, "record")? {
            if record.trim().is_empty() {
                item.record = None;
            } else {
                match resolve_record(&self.data_dir, record.trim()) {
                    Ok(resolved) => item.record = Some(resolved),
                    Err(message) => return Ok(error(message)),
                }
            }
        }
        item.updated_at = monotonic_updated_at(&item.updated_at, &now);
        store.items[index] = item;
        save_todo_items(&self.data_dir, &store).map_err(fail)?;
        let saved = &store.items[index];
        append_notice(&self.data_dir, "edited", saved, &saved.updated_at);
        let item = with_resolved_records(&self.data_dir, std::slice::from_ref(saved))?
            .into_iter()
            .next()
            .expect("one resolved item");
        Ok(json!({"ok": true, "updated": id, "item": item}))
    }

    fn notify_action(&self, args: &Value) -> Result<Value, ToolError> {
        let mut store = load_todo_items(&self.data_dir).map_err(fail)?;
        let Some(id) = opt_string(args, "id")? else {
            return Ok(error("missing id"));
        };
        let Some(index) = store.items.iter().position(|item| item.id == id) else {
            return Ok(error(format!("item not found: {id}")));
        };
        if let Some(value) = busy_if_reserved_by_other(&self.data_dir, &id) {
            return Ok(value);
        }
        let mut item = store.items[index].clone();
        let now = (self.now)();
        let updated_at = monotonic_updated_at(&item.updated_at, &now);
        let line = context_line(&updated_at, "notified the owner");
        item.context = append_line(item.context.as_deref(), &line);
        item.updated_at = updated_at.clone();
        store.items[index] = item;
        save_todo_items(&self.data_dir, &store).map_err(fail)?;
        Ok(json!({"ok": true, "notified": id, "at": updated_at}))
    }

    pub(super) fn execute(&self, args: &Value) -> Result<Value, ToolError> {
        let _guard = lock();
        let action = action_of(args)?;
        match action.as_str() {
            "list" => self.list_action(args),
            "add" => self.add_action(args),
            "get" => self.get_action(args),
            "update" | "delete" => self.update_or_delete(args, &action),
            "notify" => self.notify_action(args),
            other => Ok(error(format!("unrecognized action: {other}"))),
        }
    }
}

fn fail(error: impl std::fmt::Display) -> ToolError {
    ToolError::Failed(error.to_string())
}
