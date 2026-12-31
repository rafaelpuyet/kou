//! Validates and normalizes tool inputs against the tool's JSON Schema.
use regex::Regex;
use serde_json::{Map, Value, json};

fn received(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

fn issue_code(code: &str, path: &[Value], message: String) -> Value {
    json!({"code": code, "path": path, "message": message})
}

fn invalid_type(expected: &str, value: &Value, path: &[Value]) -> Value {
    json!({
        "expected": expected,
        "code": "invalid_type",
        "path": path,
        "message": format!("Invalid input: expected {expected}, received {}", received(value))
    })
}

fn invalid_option(values: &[Value], path: &[Value]) -> Value {
    let options = values
        .iter()
        .map(|value| serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_owned()))
        .collect::<Vec<_>>()
        .join("|");
    json!({
        "code": "invalid_value",
        "values": values,
        "path": path,
        "message": format!("Invalid option: expected one of {options}")
    })
}

fn type_matches(kind: &str, value: &Value) -> bool {
    match kind {
        "null" => value.is_null(),
        "boolean" => value.is_boolean(),
        "string" => value.is_string(),
        "array" => value.is_array(),
        "object" => value.is_object(),
        "integer" => {
            value.as_i64().is_some()
                || value.as_u64().is_some()
                || value.as_f64().is_some_and(|number| number.fract() == 0.0)
        }
        "number" => value.is_number(),
        _ => true,
    }
}

fn schema_types(schema: &Value) -> Vec<String> {
    match schema.get("type") {
        Some(Value::String(kind)) => vec![kind.clone()],
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect(),
        _ => Vec::new(),
    }
}

fn missing_issue(schema: &Value, path: &[Value]) -> Value {
    if let Some(values) = schema.get("enum").and_then(Value::as_array) {
        return invalid_option(values, path);
    }
    if let Some(constant) = schema.get("const") {
        return invalid_option(std::slice::from_ref(constant), path);
    }
    let expected = schema_types(schema)
        .into_iter()
        .find(|kind| kind != "null")
        .unwrap_or_else(|| "unknown".to_owned());
    json!({
        "expected": expected,
        "code": "invalid_type",
        "path": path,
        "message": format!("Invalid input: expected {expected}, received undefined")
    })
}

fn validate_object(schema: &Value, input: &Value, path: &[Value]) -> Result<Value, Vec<Value>> {
    let Some(object) = input.as_object() else {
        return Err(vec![invalid_type("object", input, path)]);
    };
    let properties = schema.get("properties").and_then(Value::as_object);
    let required: Vec<&str> = schema
        .get("required")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let mut issues = Vec::new();
    let mut output = Map::new();
    if let Some(properties) = properties {
        for (key, property_schema) in properties {
            let mut child_path = path.to_vec();
            child_path.push(Value::String(key.clone()));
            if let Some(value) = object.get(key) {
                match normalize_value(property_schema, value, &child_path) {
                    Ok(normalized) => {
                        output.insert(key.clone(), normalized);
                    }
                    Err(mut child) => issues.append(&mut child),
                }
            } else if let Some(default) = property_schema.get("default") {
                output.insert(key.clone(), default.clone());
            } else if required.contains(&key.as_str()) {
                issues.push(missing_issue(property_schema, &child_path));
            }
        }
    }
    if schema.get("additionalProperties") != Some(&Value::Bool(false)) {
        for (key, value) in object {
            if !properties.is_some_and(|properties| properties.contains_key(key)) {
                output.insert(key.clone(), value.clone());
            }
        }
    }
    if issues.is_empty() {
        Ok(Value::Object(output))
    } else {
        Err(issues)
    }
}

fn validate_array(schema: &Value, input: &Value, path: &[Value]) -> Result<Value, Vec<Value>> {
    let Some(items) = input.as_array() else {
        return Err(vec![invalid_type("array", input, path)]);
    };
    let mut issues = Vec::new();
    if let Some(min) = schema.get("minItems").and_then(Value::as_u64)
        && (items.len() as u64) < min
    {
        issues.push(issue_code(
            "too_small",
            path,
            format!("Too small: expected array to have >={min} items"),
        ));
    }
    if let Some(max) = schema.get("maxItems").and_then(Value::as_u64)
        && (items.len() as u64) > max
    {
        issues.push(issue_code(
            "too_big",
            path,
            format!("Too big: expected array to have <={max} items"),
        ));
    }
    let mut output = Vec::with_capacity(items.len());
    if let Some(item_schema) = schema.get("items") {
        for (index, item) in items.iter().enumerate() {
            let mut child_path = path.to_vec();
            child_path.push(Value::from(index));
            match normalize_value(item_schema, item, &child_path) {
                Ok(normalized) => output.push(normalized),
                Err(mut child) => issues.append(&mut child),
            }
        }
    } else {
        output.extend(items.iter().cloned());
    }
    if issues.is_empty() {
        Ok(Value::Array(output))
    } else {
        Err(issues)
    }
}

fn validate_scalar(
    schema: &Value,
    input: &Value,
    path: &[Value],
    kind: &str,
) -> Result<Value, Vec<Value>> {
    if !type_matches(kind, input) {
        return Err(vec![invalid_type(kind, input, path)]);
    }
    if let Some(values) = schema.get("enum").and_then(Value::as_array)
        && !values.contains(input)
    {
        return Err(vec![invalid_option(values, path)]);
    }
    if let Some(constant) = schema.get("const")
        && input != constant
    {
        return Err(vec![invalid_option(std::slice::from_ref(constant), path)]);
    }
    if let Some(text) = input.as_str() {
        let count = text.chars().count() as u64;
        if let Some(min) = schema.get("minLength").and_then(Value::as_u64)
            && count < min
        {
            return Err(vec![issue_code(
                "too_small",
                path,
                format!("Too small: expected string to have >={min} characters"),
            )]);
        }
        if let Some(max) = schema.get("maxLength").and_then(Value::as_u64)
            && count > max
        {
            return Err(vec![issue_code(
                "too_big",
                path,
                format!("Too big: expected string to have <={max} characters"),
            )]);
        }
        if let Some(pattern) = schema.get("pattern").and_then(Value::as_str)
            && let Ok(regex) = Regex::new(pattern)
            && !regex.is_match(text)
        {
            return Err(vec![issue_code(
                "invalid_format",
                path,
                format!("Invalid string: must match pattern {pattern}"),
            )]);
        }
    }
    if let Some(number) = input.as_f64() {
        if let Some(min) = schema.get("minimum").and_then(Value::as_f64)
            && number < min
        {
            return Err(vec![issue_code(
                "too_small",
                path,
                format!("Too small: expected number to be >={min}"),
            )]);
        }
        if let Some(max) = schema.get("maximum").and_then(Value::as_f64)
            && number > max
        {
            return Err(vec![issue_code(
                "too_big",
                path,
                format!("Too big: expected number to be <={max}"),
            )]);
        }
        if let Some(min) = schema.get("exclusiveMinimum").and_then(Value::as_f64)
            && number <= min
        {
            return Err(vec![issue_code(
                "too_small",
                path,
                format!("Too small: expected number to be >{min}"),
            )]);
        }
        if let Some(max) = schema.get("exclusiveMaximum").and_then(Value::as_f64)
            && number >= max
        {
            return Err(vec![issue_code(
                "too_big",
                path,
                format!("Too big: expected number to be <{max}"),
            )]);
        }
    }
    Ok(input.clone())
}

fn normalize_value(schema: &Value, input: &Value, path: &[Value]) -> Result<Value, Vec<Value>> {
    if let Some(branches) = schema
        .get("anyOf")
        .or_else(|| schema.get("oneOf"))
        .and_then(Value::as_array)
    {
        let mut first_error = None;
        for branch in branches {
            match normalize_value(branch, input, path) {
                Ok(value) => return Ok(value),
                Err(error) => {
                    if first_error.is_none() {
                        first_error = Some(error);
                    }
                }
            }
        }
        return Err(first_error.unwrap_or_else(|| {
            vec![issue_code(
                "invalid_union",
                path,
                "Invalid input".to_owned(),
            )]
        }));
    }
    if let Some(values) = schema.get("enum").and_then(Value::as_array)
        && !values.contains(input)
    {
        return Err(vec![invalid_option(values, path)]);
    }
    if let Some(constant) = schema.get("const")
        && input != constant
    {
        return Err(vec![invalid_option(std::slice::from_ref(constant), path)]);
    }
    let types = schema_types(schema);
    if types.is_empty() {
        return Ok(input.clone());
    }
    let chosen = if input.is_null() {
        types.iter().find(|kind| kind.as_str() == "null")
    } else {
        types.iter().find(|kind| type_matches(kind, input))
    };
    let Some(kind) = chosen else {
        let expected = types
            .iter()
            .find(|kind| kind.as_str() != "null")
            .cloned()
            .unwrap_or_else(|| "null".to_owned());
        return Err(vec![invalid_type(&expected, input, path)]);
    };
    match kind.as_str() {
        "object" => validate_object(schema, input, path),
        "array" => validate_array(schema, input, path),
        "null" => Ok(Value::Null),
        other => validate_scalar(schema, input, path, other),
    }
}

/// Validates a tool input, stripping unknown keys and applying defaults like the upstream schema.
/// Like `normalize_input` for a call the model wrote. `send_message` checks its own input and
/// answers with the reason, so the model can correct it.
pub fn normalize_call(name: &str, schema: &Value, input: &Value) -> Result<Value, Vec<Value>> {
    if name == "send_message" {
        return Ok(input.clone());
    }
    normalize_input(schema, input)
}

pub fn normalize_input(schema: &Value, input: &Value) -> Result<Value, Vec<Value>> {
    normalize_value(schema, input, &[])
}

pub fn format_issues(issues: &[Value]) -> String {
    issues
        .iter()
        .map(|issue| {
            let path = issue
                .get("path")
                .and_then(Value::as_array)
                .map(|parts| {
                    parts
                        .iter()
                        .map(|part| match part {
                            Value::String(text) => text.clone(),
                            other => other.to_string(),
                        })
                        .collect::<Vec<_>>()
                        .join(".")
                })
                .filter(|path| !path.is_empty())
                .unwrap_or_else(|| "input".to_owned());
            let message = issue
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("invalid");
            format!("{path}: {message}")
        })
        .collect::<Vec<_>>()
        .join("; ")
}

/// The error text the model receives when a tool input fails schema validation.
/// The answer to a call whose arguments are not JSON.
pub fn broken_arguments_content(tool: &str, text: &str, error: &serde_json::Error) -> String {
    format!(
        "AI_InvalidToolInputError: Invalid input for tool {tool}: AI_JSONParseError: JSON parsing failed: Text: {text}.\nError message: {error}"
    )
}

pub fn validation_error_content(tool: &str, input: &Value, issues: &[Value]) -> String {
    let value = serde_json::to_string(input).unwrap_or_else(|_| "null".to_owned());
    let issues = serde_json::to_string_pretty(issues).unwrap_or_else(|_| "[]".to_owned());
    format!(
        "AI_InvalidToolInputError: Invalid input for tool {tool}: AI_TypeValidationError: Type validation failed: Value: {value}.\nError message: {issues}"
    )
}
