use serde_json::Value;

use super::registry::ToolError;

pub(crate) fn opt_string(args: &Value, key: &str) -> Result<Option<String>, ToolError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(ToolError::Failed(format!("{key} must be a string"))),
    }
}

pub(crate) fn opt_bool(args: &Value, key: &str) -> Result<Option<bool>, ToolError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(*value)),
        Some(_) => Err(ToolError::Failed(format!("{key} must be a boolean"))),
    }
}

pub(crate) fn opt_u64(args: &Value, key: &str) -> Result<Option<u64>, ToolError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(number)) => number
            .as_u64()
            .map(Some)
            .ok_or_else(|| ToolError::Failed(format!("{key} must be a positive integer"))),
        Some(_) => Err(ToolError::Failed(format!(
            "{key} must be a positive integer"
        ))),
    }
}

pub(crate) fn opt_string_list(args: &Value, key: &str) -> Result<Option<Vec<String>>, ToolError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(items)) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let Some(text) = item.as_str() else {
                    return Err(ToolError::Failed(format!(
                        "{key} must be an array of strings"
                    )));
                };
                out.push(text.to_owned());
            }
            Ok(Some(out))
        }
        Some(_) => Err(ToolError::Failed(format!(
            "{key} must be an array of strings"
        ))),
    }
}
