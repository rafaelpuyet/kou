//! JSON Schema validation for tool arguments restored from a saved approval.
use serde_json::Value;

fn resolve_pointer<'a>(root: &'a Value, reference: &str) -> Option<&'a Value> {
    let path = reference.strip_prefix('#')?;
    if path.is_empty() {
        return Some(root);
    }
    let path = path.strip_prefix('/')?;
    let mut current = root;
    for raw in path.split('/') {
        let key = raw.replace("~1", "/").replace("~0", "~");
        current = match current {
            Value::Object(map) => map.get(&key)?,
            Value::Array(items) => items.get(key.parse::<usize>().ok()?)?,
            _ => return None,
        };
    }
    Some(current)
}

fn type_matches(kind: &str, value: &Value) -> bool {
    match kind {
        "object" => value.is_object(),
        "array" => value.is_array(),
        "string" => value.is_string(),
        "boolean" => value.is_boolean(),
        "null" => value.is_null(),
        "number" => value.is_number(),
        "integer" => match value {
            Value::Number(number) => {
                number.is_i64()
                    || number.is_u64()
                    || number.as_f64().is_some_and(|n| n.fract() == 0.0)
            }
            _ => false,
        },
        _ => true,
    }
}

fn as_f64(value: &Value) -> Option<f64> {
    value.as_f64()
}

fn matches(root: &Value, schema: &Value, value: &Value, depth: usize) -> bool {
    if depth > 64 {
        return true;
    }
    let schema = match schema {
        Value::Bool(allowed) => return *allowed,
        Value::Object(map) => map,
        _ => return true,
    };
    if let Some(reference) = schema.get("$ref").and_then(Value::as_str)
        && let Some(target) = resolve_pointer(root, reference)
        && !matches(root, target, value, depth + 1)
    {
        return false;
    }
    if let Some(kind) = schema.get("type") {
        let ok = match kind {
            Value::String(kind) => type_matches(kind, value),
            Value::Array(kinds) => kinds
                .iter()
                .filter_map(Value::as_str)
                .any(|kind| type_matches(kind, value)),
            _ => true,
        };
        if !ok {
            return false;
        }
    }
    if let Some(expected) = schema.get("const")
        && expected != value
    {
        return false;
    }
    if let Some(Value::Array(values)) = schema.get("enum")
        && !values.iter().any(|allowed| allowed == value)
    {
        return false;
    }
    if let Some(inner) = schema.get("not")
        && matches(root, inner, value, depth + 1)
    {
        return false;
    }
    for key in ["anyOf", "oneOf"] {
        if let Some(Value::Array(options)) = schema.get(key) {
            let count = options
                .iter()
                .filter(|option| matches(root, option, value, depth + 1))
                .count();
            if count == 0 || (key == "oneOf" && count != 1) {
                return false;
            }
        }
    }
    if let Some(Value::Array(options)) = schema.get("allOf")
        && !options
            .iter()
            .all(|option| matches(root, option, value, depth + 1))
    {
        return false;
    }
    if let Some(condition) = schema.get("if") {
        let branch = if matches(root, condition, value, depth + 1) {
            schema.get("then")
        } else {
            schema.get("else")
        };
        if let Some(branch) = branch
            && !matches(root, branch, value, depth + 1)
        {
            return false;
        }
    }
    match value {
        Value::String(text) => {
            let chars = text.chars().count() as u64;
            if schema
                .get("minLength")
                .and_then(Value::as_u64)
                .is_some_and(|min| chars < min)
                || schema
                    .get("maxLength")
                    .and_then(Value::as_u64)
                    .is_some_and(|max| chars > max)
            {
                return false;
            }
            if let Some(pattern) = schema.get("pattern").and_then(Value::as_str)
                && let Ok(regex) = regex::Regex::new(pattern)
                && !regex.is_match(text)
            {
                return false;
            }
        }
        Value::Array(items) => {
            if schema
                .get("minItems")
                .and_then(Value::as_u64)
                .is_some_and(|min| (items.len() as u64) < min)
                || schema
                    .get("maxItems")
                    .and_then(Value::as_u64)
                    .is_some_and(|max| (items.len() as u64) > max)
            {
                return false;
            }
            if let Some(prefix) = schema.get("prefixItems").and_then(Value::as_array) {
                for (index, item_schema) in prefix.iter().enumerate() {
                    if let Some(item) = items.get(index)
                        && !matches(root, item_schema, item, depth + 1)
                    {
                        return false;
                    }
                }
                if let Some(items_schema) = schema.get("items")
                    && !items
                        .iter()
                        .skip(prefix.len())
                        .all(|item| matches(root, items_schema, item, depth + 1))
                {
                    return false;
                }
            } else if let Some(items_schema) = schema.get("items")
                && !items
                    .iter()
                    .all(|item| matches(root, items_schema, item, depth + 1))
            {
                return false;
            }
            if schema.get("uniqueItems").and_then(Value::as_bool) == Some(true) {
                for index in 0..items.len() {
                    if items[..index].iter().any(|other| other == &items[index]) {
                        return false;
                    }
                }
            }
            if let Some(contains) = schema.get("contains") {
                let count = items
                    .iter()
                    .filter(|item| matches(root, contains, item, depth + 1))
                    .count() as u64;
                let min = schema
                    .get("minContains")
                    .and_then(Value::as_u64)
                    .unwrap_or(1);
                let max = schema.get("maxContains").and_then(Value::as_u64);
                if count < min || max.is_some_and(|max| count > max) {
                    return false;
                }
            }
        }
        Value::Number(number) => {
            let Some(value) = number.as_f64() else {
                return true;
            };
            if schema
                .get("minimum")
                .and_then(as_f64)
                .is_some_and(|min| value < min)
                || schema
                    .get("maximum")
                    .and_then(as_f64)
                    .is_some_and(|max| value > max)
                || schema
                    .get("exclusiveMinimum")
                    .and_then(as_f64)
                    .is_some_and(|min| value <= min)
                || schema
                    .get("exclusiveMaximum")
                    .and_then(as_f64)
                    .is_some_and(|max| value >= max)
            {
                return false;
            }
            if let Some(step) = schema.get("multipleOf").and_then(as_f64)
                && step > 0.0
            {
                let ratio = value / step;
                if (ratio - ratio.round()).abs() > 1e-9 {
                    return false;
                }
            }
        }
        Value::Object(map) => {
            let len = map.len() as u64;
            if schema
                .get("minProperties")
                .and_then(Value::as_u64)
                .is_some_and(|min| len < min)
                || schema
                    .get("maxProperties")
                    .and_then(Value::as_u64)
                    .is_some_and(|max| len > max)
            {
                return false;
            }
            if let Some(Value::Array(required)) = schema.get("required")
                && required
                    .iter()
                    .filter_map(Value::as_str)
                    .any(|key| !map.contains_key(key))
            {
                return false;
            }
            if let Some(Value::Object(dependent)) = schema.get("dependentRequired") {
                for (key, fields) in dependent {
                    if !map.contains_key(key) {
                        continue;
                    }
                    if let Value::Array(fields) = fields
                        && fields
                            .iter()
                            .filter_map(Value::as_str)
                            .any(|field| !map.contains_key(field))
                    {
                        return false;
                    }
                }
            }
            if let Some(names) = schema.get("propertyNames") {
                for key in map.keys() {
                    if !matches(root, names, &Value::String(key.clone()), depth + 1) {
                        return false;
                    }
                }
            }
            let properties = schema.get("properties").and_then(Value::as_object);
            let patterns: Vec<(regex::Regex, &Value)> = schema
                .get("patternProperties")
                .and_then(Value::as_object)
                .map(|map| {
                    map.iter()
                        .filter_map(|(pattern, child)| {
                            regex::Regex::new(pattern).ok().map(|regex| (regex, child))
                        })
                        .collect()
                })
                .unwrap_or_default();
            let mut evaluated = std::collections::BTreeSet::new();
            if let Some(properties) = properties {
                for (key, child) in properties {
                    if let Some(item) = map.get(key) {
                        evaluated.insert(key.as_str());
                        if !matches(root, child, item, depth + 1) {
                            return false;
                        }
                    }
                }
            }
            for (regex, child) in &patterns {
                for (key, item) in map {
                    if regex.is_match(key) {
                        evaluated.insert(key.as_str());
                        if !matches(root, child, item, depth + 1) {
                            return false;
                        }
                    }
                }
            }
            if let Some(additional) = schema.get("additionalProperties")
                && let Some(unmatched) = map.keys().find(|key| !evaluated.contains(key.as_str()))
            {
                match additional {
                    Value::Bool(false) => return false,
                    Value::Bool(true) => {}
                    other => {
                        let item = &map[unmatched];
                        if !matches(root, other, item, depth + 1) {
                            return false;
                        }
                    }
                }
            }
        }
        _ => {}
    }
    true
}

pub fn valid_schema(schema: &Value, value: &Value) -> bool {
    matches(schema, schema, value, 0)
}
