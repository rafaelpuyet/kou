use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

use crate::tools::ToolError;

pub(crate) fn req_string(args: &Value, key: &str) -> Result<String, ToolError> {
    match args.get(key) {
        Some(Value::String(value)) => Ok(value.clone()),
        Some(_) => Err(ToolError::Failed(format!("{key} must be a string"))),
        None => Err(ToolError::Failed(format!("{key} is required"))),
    }
}

pub(crate) fn opt_string(args: &Value, key: &str) -> Result<Option<String>, ToolError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(ToolError::Failed(format!("{key} must be a string"))),
    }
}

pub(crate) fn opt_bool(args: &Value, key: &str) -> Result<bool, ToolError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(value)) => Ok(*value),
        Some(_) => Err(ToolError::Failed(format!("{key} must be a boolean"))),
    }
}

pub(crate) fn opt_version(args: &Value) -> Result<Option<i64>, ToolError> {
    match args.get("version") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(number)) => match number.as_i64() {
            Some(value) if value > 0 => Ok(Some(value)),
            _ => Err(ToolError::Failed(
                "version must be a positive integer".to_owned(),
            )),
        },
        Some(_) => Err(ToolError::Failed(
            "version must be a positive integer".to_owned(),
        )),
    }
}

pub(crate) fn opt_strings(args: &Value, key: &str) -> Result<Vec<String>, ToolError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => {
            if items.len() > 30 {
                return Err(ToolError::Failed(format!("{key} holds at most 30 items")));
            }
            let mut out = Vec::new();
            for item in items {
                let Some(text) = item.as_str() else {
                    return Err(ToolError::Failed(format!(
                        "{key} must be an array of strings"
                    )));
                };
                let chars = text.chars().count();
                if chars == 0 || chars > 120 {
                    return Err(ToolError::Failed(format!(
                        "each {key} value must have 1 to 120 characters"
                    )));
                }
                out.push(text.to_owned());
            }
            Ok(out)
        }
        Some(_) => Err(ToolError::Failed(format!(
            "{key} must be an array of strings"
        ))),
    }
}

pub(crate) fn check_len(value: &str, label: &str, max: usize) -> Result<(), ToolError> {
    let chars = value.chars().count();
    if chars == 0 || chars > max {
        return Err(ToolError::Failed(format!(
            "{label} must have 1 to {max} characters"
        )));
    }
    Ok(())
}

static DOC_ID: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9_.-]*$").expect("doc id regex"));

pub(crate) fn check_doc_id(id: &str) -> Result<(), ToolError> {
    check_len(id, "id", 120)?;
    if !DOC_ID.is_match(id) {
        return Err(ToolError::Failed(
            "id may only contain letters, digits, dot, dash and underscore".to_owned(),
        ));
    }
    Ok(())
}
