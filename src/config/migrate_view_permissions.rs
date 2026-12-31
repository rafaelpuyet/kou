// One-time migration of the retired `view` tool permission to `widget`. Runs before schema
// parsing, keeps a `.bak` copy and rewrites kou.config.json atomically. When both rules exist,
// `widget` keeps precedence per action, matching the old runtime merge.
use std::path::Path;

use serde_json::{Map, Value};

use super::{log_warn, persist};
use crate::util::logger;

fn is_rule(value: &Value) -> bool {
    matches!(value, Value::String(_) | Value::Object(_))
}

fn merge_view_rule(legacy: &Value, current: Option<&Value>) -> Option<Value> {
    let current_is_rule = current.is_some_and(is_rule);
    if !current_is_rule {
        return if is_rule(legacy) {
            Some(legacy.clone())
        } else {
            current.cloned()
        };
    }
    let current = current?;
    if matches!(current, Value::String(_)) {
        return Some(current.clone());
    }
    let Value::Object(current_map) = current else {
        return Some(current.clone());
    };
    match legacy {
        Value::String(rule) => {
            let mut out = Map::new();
            out.insert("*".to_owned(), Value::String(rule.clone()));
            for (key, value) in current_map {
                out.insert(key.clone(), value.clone());
            }
            Some(Value::Object(out))
        }
        Value::Object(legacy_map) => {
            let mut out = legacy_map.clone();
            for (key, value) in current_map {
                out.insert(key.clone(), value.clone());
            }
            Some(Value::Object(out))
        }
        _ => Some(current.clone()),
    }
}

pub fn needs_view_permission_migration(raw: &Map<String, Value>) -> bool {
    raw.get("permissions")
        .and_then(Value::as_object)
        .and_then(|permissions| permissions.get("tools"))
        .and_then(Value::as_object)
        .is_some_and(|tools| tools.contains_key("view"))
}

pub fn migrate_legacy_view_permissions(
    raw: Map<String, Value>,
    config_path: &Path,
) -> Map<String, Value> {
    let Some(Value::Object(permissions)) = raw.get("permissions") else {
        return raw;
    };
    let Some(Value::Object(tools)) = permissions.get("tools") else {
        return raw;
    };
    let Some(legacy) = tools.get("view") else {
        return raw;
    };
    let merged = merge_view_rule(legacy, tools.get("widget"));
    let mut next_tools = Map::new();
    for (name, rule) in tools {
        if name != "view" {
            next_tools.insert(name.clone(), rule.clone());
        }
    }
    if let Some(widget) = merged {
        next_tools.insert("widget".to_owned(), widget);
    }
    let mut next_permissions = permissions.clone();
    next_permissions.insert("tools".to_owned(), Value::Object(next_tools));
    let mut next = raw;
    next.insert("permissions".to_owned(), Value::Object(next_permissions));
    match persist::backup_and_write(config_path, &next) {
        Ok(()) => logger::info(format!(
            "[config] migrated legacy view permission to widget in {}",
            config_path.display()
        )),
        Err(error) => log_warn(&format!(
            "[config] could not persist view permission migration ({error}); using it in memory"
        )),
    }
    next
}
