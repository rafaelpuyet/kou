//! Normalized external tool catalog and the `list`/`describe` views the model reads.
use std::collections::{BTreeMap, BTreeSet};

use serde::Deserialize;
use serde_json::{Map, Value, json};

use super::constants::CODEMODE_CORE_TOOL_NAMES;

const RESERVED_IDENTIFIERS: [&str; 3] = ["__proto__", "prototype", "constructor"];
const FILTERED_TOOLS: [&str; 4] = [
    "get_prompt",
    "list_prompts",
    "list_resources",
    "read_resource",
];

#[derive(Debug, Clone, Deserialize)]
pub struct CodemodeInput {
    pub action: String,
    pub server: Option<String>,
    pub query: Option<String>,
    pub limit: Option<i64>,
    pub offset: Option<i64>,
    pub tools: Option<Vec<String>>,
    pub code: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CodemodeCatalogEntry {
    pub server: String,
    pub tool: String,
    pub name: String,
    pub original_server: String,
    pub original_tool: String,
    pub description: Option<String>,
    pub input_schema: Value,
    pub output_schema: Option<Value>,
    pub read_only: bool,
}

/// One external tool as the host knows it, before name normalization.
#[derive(Debug, Clone, PartialEq)]
pub struct CodemodeExternalTool {
    pub server: String,
    pub name: String,
    pub description: Option<String>,
    pub input_schema: Option<Value>,
    pub output_schema: Option<Value>,
    pub read_only: bool,
}

fn fold_char(ch: char) -> Option<char> {
    let lower = ch.to_lowercase().next().unwrap_or(ch);
    if lower.is_ascii_alphanumeric() {
        return Some(lower);
    }
    match lower {
        'á' | 'à' | 'â' | 'ä' | 'ã' | 'å' => Some('a'),
        'é' | 'è' | 'ê' | 'ë' => Some('e'),
        'í' | 'ì' | 'î' | 'ï' => Some('i'),
        'ó' | 'ò' | 'ô' | 'ö' | 'õ' => Some('o'),
        'ú' | 'ù' | 'û' | 'ü' => Some('u'),
        'ñ' => Some('n'),
        'ç' => Some('c'),
        'ý' | 'ÿ' => Some('y'),
        _ => None,
    }
}

/// Code-friendly snake_case identifier: lowercase ASCII letters, digits and underscores.
pub fn normalize_mcp_identifier(raw: &str, fallback: &str) -> String {
    let mut out = String::new();
    let mut pending_underscore = false;
    for ch in raw.chars() {
        match fold_char(ch) {
            Some(folded) => {
                if pending_underscore && !out.is_empty() {
                    out.push('_');
                }
                pending_underscore = false;
                out.push(folded);
            }
            None => pending_underscore = true,
        }
    }
    if out.is_empty() {
        out = fallback.to_owned();
    }
    if out.starts_with(|c: char| c.is_ascii_digit()) {
        out.insert(0, '_');
    }
    if RESERVED_IDENTIFIERS.contains(&out.as_str()) {
        out.push('_');
    }
    out
}

fn unique_name(base: String, taken: &mut BTreeSet<String>) -> String {
    if taken.insert(base.clone()) {
        return base;
    }
    let mut suffix = 2usize;
    loop {
        let candidate = format!("{base}_{suffix}");
        if taken.insert(candidate.clone()) {
            return candidate;
        }
        suffix += 1;
    }
}

pub fn build_catalog(tools: &[CodemodeExternalTool]) -> Vec<CodemodeCatalogEntry> {
    let mut taken_servers: BTreeSet<String> = CODEMODE_CORE_TOOL_NAMES
        .iter()
        .map(|name| (*name).to_owned())
        .collect();
    let mut server_names: BTreeMap<String, String> = BTreeMap::new();
    let mut taken_tools: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut out = Vec::new();
    for tool in tools {
        let normalized_tool = normalize_mcp_identifier(&tool.name, "tool");
        if FILTERED_TOOLS.contains(&tool.name.as_str())
            || FILTERED_TOOLS.contains(&normalized_tool.as_str())
        {
            continue;
        }
        let server = match server_names.get(&tool.server) {
            Some(existing) => existing.clone(),
            None => {
                let name = unique_name(
                    normalize_mcp_identifier(&tool.server, "server"),
                    &mut taken_servers,
                );
                server_names.insert(tool.server.clone(), name.clone());
                name
            }
        };
        let names = taken_tools.entry(server.clone()).or_default();
        let tool_name = unique_name(normalized_tool, names);
        out.push(CodemodeCatalogEntry {
            name: format!("{server}.{tool_name}"),
            server,
            tool: tool_name,
            original_server: tool.server.clone(),
            original_tool: tool.name.clone(),
            description: tool.description.clone(),
            input_schema: tool
                .input_schema
                .clone()
                .unwrap_or_else(|| json!({"type": "object", "properties": {}})),
            output_schema: tool.output_schema.clone(),
            read_only: tool.read_only,
        });
    }
    out
}

pub fn clip_description(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_owned();
    }
    let kept: String = text.chars().take(max.saturating_sub(3)).collect();
    format!("{kept}...")
}

pub fn list_catalog(entries: &[CodemodeCatalogEntry], input: &CodemodeInput) -> Value {
    let mut servers: Vec<(String, usize)> = Vec::new();
    for entry in entries {
        match servers.iter_mut().find(|(name, _)| name == &entry.server) {
            Some((_, count)) => *count += 1,
            None => servers.push((entry.server.clone(), 1)),
        }
    }
    let server_filter = input
        .server
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let normalized_filter = server_filter.map(|value| normalize_mcp_identifier(value, "server"));
    let terms: Vec<String> = input
        .query
        .as_deref()
        .unwrap_or("")
        .to_lowercase()
        .split_whitespace()
        .map(str::to_owned)
        .collect();
    let matching: Vec<&CodemodeCatalogEntry> = entries
        .iter()
        .filter(|entry| {
            if let Some(filter) = server_filter
                && entry.server != filter
                && Some(&entry.server) != normalized_filter.as_ref()
            {
                return false;
            }
            if terms.is_empty() {
                return true;
            }
            let haystack = format!(
                "{} {} {}",
                entry.server,
                entry.tool,
                entry.description.as_deref().unwrap_or("")
            )
            .to_lowercase();
            terms.iter().all(|term| haystack.contains(term))
        })
        .collect();
    let limit = input.limit.unwrap_or(50).clamp(1, 100) as usize;
    let offset = input.offset.unwrap_or(0).max(0) as usize;
    let tools: Vec<Value> = matching
        .iter()
        .skip(offset)
        .take(limit)
        .map(|entry| {
            let mut object = Map::new();
            object.insert("name".to_owned(), json!(entry.name));
            object.insert("server".to_owned(), json!(entry.server));
            object.insert("tool".to_owned(), json!(entry.tool));
            if let Some(description) = &entry.description {
                object.insert(
                    "description".to_owned(),
                    json!(clip_description(description, 400)),
                );
            }
            if entry.read_only {
                object.insert("readOnly".to_owned(), json!(true));
            }
            Value::Object(object)
        })
        .collect();
    let servers: Vec<Value> = servers
        .into_iter()
        .map(|(name, tools)| json!({"name": name, "tools": tools}))
        .collect();
    json!({
        "total": matching.len(),
        "offset": offset,
        "limit": limit,
        "servers": servers,
        "tools": tools,
    })
}

pub fn describe_catalog(
    entries: &[CodemodeCatalogEntry],
    names: Option<&[String]>,
) -> Result<Value, String> {
    let Some(names) = names.filter(|names| !names.is_empty()) else {
        return Err(r#"describe requires tools: ["server.tool"] or ["server"]"#.to_owned());
    };
    let mut by_server: BTreeMap<&str, Vec<&CodemodeCatalogEntry>> = BTreeMap::new();
    for entry in entries {
        by_server
            .entry(entry.server.as_str())
            .or_default()
            .push(entry);
    }
    let mut picked: Vec<&CodemodeCatalogEntry> = Vec::new();
    let mut seen: BTreeSet<String> = BTreeSet::new();
    let mut missing: Vec<String> = Vec::new();
    for raw in names {
        let key = raw.trim();
        if key.is_empty() {
            continue;
        }
        if let Some(entry) = entries.iter().find(|entry| entry.name == key) {
            if seen.insert(entry.name.clone()) {
                picked.push(entry);
            }
            continue;
        }
        let normalized = normalize_mcp_identifier(key, "server");
        let Some(server_entries) = by_server
            .get(key)
            .or_else(|| by_server.get(normalized.as_str()))
        else {
            missing.push(raw.clone());
            continue;
        };
        for entry in server_entries {
            if seen.insert(entry.name.clone()) {
                picked.push(entry);
            }
        }
    }
    let tools: Vec<Value> = picked
        .iter()
        .map(|entry| {
            let mut object = Map::new();
            object.insert("name".to_owned(), json!(entry.name));
            object.insert("server".to_owned(), json!(entry.server));
            object.insert("tool".to_owned(), json!(entry.tool));
            if let Some(description) = &entry.description {
                object.insert("description".to_owned(), json!(description));
            }
            if entry.read_only {
                object.insert("readOnly".to_owned(), json!(true));
            }
            object.insert("inputSchema".to_owned(), entry.input_schema.clone());
            if let Some(output_schema) = &entry.output_schema {
                object.insert("outputSchema".to_owned(), output_schema.clone());
            }
            Value::Object(object)
        })
        .collect();
    let mut result = Map::new();
    result.insert("tools".to_owned(), Value::Array(tools));
    if !missing.is_empty() {
        result.insert("missing".to_owned(), json!(missing));
    }
    Ok(Value::Object(result))
}
