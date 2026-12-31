// Tolerant configuration parsing: each offending value falls back to its own default.
use std::collections::BTreeMap;

use serde_json::{Map, Value};

use super::model_profiles::normalize_model_profiles;
use super::types::{
    Config, EmbeddingProvider, Embeddings, ModelDecisionTarget, Permissions, Reranker,
    RerankerProvider, Subagents, Voice, VoiceFormat, VoiceProvider,
};
use super::{CONFIG_FILE, log_warn};

/// Keys the schema understands; anything else is a typo it would strip silently.
const KNOWN_TOP_LEVEL_KEYS: &[&str] = &[
    "modelProfiles",
    "decisionModel",
    "contextWindow",
    "compactionThreshold",
    "dataDir",
    "memoryDir",
    "timezone",
    "permissions",
    "memory",
    "gateway",
    "review",
    "embeddings",
    "reranker",
    "mcp",
    "mcpServers",
    "subagents",
    "voice",
    "curator",
];

fn text_at(root: &Map<String, Value>, key: &str) -> Option<String> {
    root.get(key)
        .and_then(Value::as_str)
        .map(|value| value.trim().to_owned())
}

fn positive_int_at(root: &Map<String, Value>, key: &str) -> Option<u64> {
    root.get(key)
        .and_then(Value::as_u64)
        .filter(|value| *value > 0)
}

fn object_at<'a>(root: &'a Map<String, Value>, key: &str) -> Option<&'a Map<String, Value>> {
    match root.get(key) {
        Some(Value::Object(map)) => Some(map),
        _ => None,
    }
}

/// Tolerant parse: each offending path falls back to its default behind a warning.
pub fn parse_tolerant(raw: &Map<String, Value>) -> Config {
    let mut config = Config::default();
    let warn = |key: &str| {
        log_warn(&format!(
            "[config] ignoring invalid value for \"{key}\": using the default"
        ));
    };

    let unknown: Vec<&String> = raw
        .keys()
        .filter(|key| !KNOWN_TOP_LEVEL_KEYS.contains(&key.as_str()) && !key.starts_with('$'))
        .collect();
    if !unknown.is_empty() {
        let names: Vec<&str> = unknown.iter().map(|key| key.as_str()).collect();
        log_warn(&format!(
            "[config] ignoring unknown {CONFIG_FILE} key(s): {}",
            names.join(", ")
        ));
    }

    config.model_profiles = normalize_model_profiles(raw.get("modelProfiles"));
    if let Some(decision) = object_at(raw, "decisionModel") {
        config.decision_model = ModelDecisionTarget {
            provider: text_at(decision, "provider").unwrap_or_default(),
            model: text_at(decision, "model").unwrap_or_default(),
        };
    }
    if raw.contains_key("contextWindow") {
        match positive_int_at(raw, "contextWindow") {
            Some(value) => config.context_window = Some(value),
            None => warn("contextWindow"),
        }
    }
    if let Some(value) = raw.get("compactionThreshold") {
        match value.as_f64() {
            Some(value) if value > 0.0 && value <= 1.0 => config.compaction_threshold = value,
            _ => warn("compactionThreshold"),
        }
    }
    match text_at(raw, "dataDir") {
        Some(value) if !value.is_empty() => config.data_dir = value,
        Some(_) => warn("dataDir"),
        None if raw.contains_key("dataDir") => warn("dataDir"),
        None => {}
    }
    if let Some(value) = text_at(raw, "memoryDir") {
        config.memory_dir = value;
    }
    if let Some(value) = text_at(raw, "timezone") {
        config.timezone = value;
    }
    if let Some(memory) = object_at(raw, "memory") {
        if let Some(limit) = positive_int_at(memory, "userCharLimit") {
            config.memory.user_char_limit = limit;
        }
        if let Some(limit) = positive_int_at(memory, "memoryCharLimit") {
            config.memory.memory_char_limit = limit;
        }
    }
    config.embeddings = parse_embeddings(raw.get("embeddings"));
    config.reranker = parse_reranker(raw.get("reranker"));
    config.voice = parse_voice(raw.get("voice"));
    config.subagents = Subagents {
        ttl_hours: object_at(raw, "subagents")
            .and_then(|subagents| positive_int_at(subagents, "ttlHours"))
            .unwrap_or(8),
    };
    config.permissions = parse_permissions(raw.get("permissions"));

    for key in ["gateway", "review", "mcp", "mcpServers", "curator"] {
        if let Some(value) = raw.get(key) {
            config.raw_extras.insert(key.to_owned(), value.clone());
        }
    }
    config
}

fn parse_embeddings(raw: Option<&Value>) -> Embeddings {
    let defaults = Config::default().embeddings;
    let Some(Value::Object(map)) = raw else {
        return defaults;
    };
    let provider = match map.get("provider").and_then(Value::as_str).map(str::trim) {
        None => defaults.provider,
        Some("local") => EmbeddingProvider::Local,
        Some("http") => EmbeddingProvider::Http,
        Some("auto") => EmbeddingProvider::Auto,
        Some(other) => {
            log_warn(&format!(
                "[config] ignoring invalid value for \"embeddings.provider\" ({other}): using the default"
            ));
            defaults.provider
        }
    };
    Embeddings {
        base_url: text_at(map, "baseUrl").unwrap_or(defaults.base_url),
        model: text_at(map, "model").unwrap_or(defaults.model),
        api_key: text_at(map, "apiKey").unwrap_or(defaults.api_key),
        provider,
    }
}

fn parse_reranker(raw: Option<&Value>) -> Reranker {
    let defaults = Config::default().reranker;
    let Some(Value::Object(map)) = raw else {
        return defaults;
    };
    let provider = match map.get("provider").and_then(Value::as_str).map(str::trim) {
        None => defaults.provider,
        Some("local") => RerankerProvider::Local,
        Some("http") => RerankerProvider::Http,
        Some("auto") => RerankerProvider::Auto,
        Some("off") => RerankerProvider::Off,
        Some(other) => {
            log_warn(&format!(
                "[config] ignoring invalid value for \"reranker.provider\" ({other}): using the default"
            ));
            defaults.provider
        }
    };
    Reranker {
        base_url: text_at(map, "baseUrl").unwrap_or(defaults.base_url),
        model: text_at(map, "model").unwrap_or(defaults.model),
        api_key: text_at(map, "apiKey").unwrap_or(defaults.api_key),
        provider,
    }
}

fn parse_voice(raw: Option<&Value>) -> Voice {
    let defaults = Config::default().voice;
    let Some(Value::Object(map)) = raw else {
        return defaults;
    };
    let speed = match map.get("speed") {
        None => defaults.speed,
        Some(value) => match value.as_f64() {
            Some(value) if value > 0.0 && value <= 3.0 => value,
            _ => {
                log_warn("[config] ignoring invalid value for \"voice.speed\": using the default");
                defaults.speed
            }
        },
    };
    let mut providers = BTreeMap::new();
    if let Some(Value::Object(list)) = map.get("providers") {
        for (name, entry) in list {
            // An engine without a command cannot run, so the entry is dropped rather than guessed.
            let Value::Object(entry) = entry else {
                continue;
            };
            let Some(command) = text_at(entry, "command").filter(|command| !command.is_empty())
            else {
                continue;
            };
            let args = match entry.get("args") {
                None => vec!["{text}".to_owned(), "{output}".to_owned()],
                Some(Value::Array(items)) => items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect(),
                Some(_) => vec!["{text}".to_owned(), "{output}".to_owned()],
            };
            let format = match entry.get("format").and_then(Value::as_str) {
                None | Some("mp3") => VoiceFormat::Mp3,
                Some("wav") => VoiceFormat::Wav,
                Some(_) => VoiceFormat::Mp3,
            };
            providers.insert(
                name.clone(),
                VoiceProvider {
                    command,
                    args,
                    format,
                },
            );
        }
    }
    Voice {
        provider: text_at(map, "provider")
            .filter(|v| !v.is_empty())
            .unwrap_or(defaults.provider),
        voice: text_at(map, "voice").unwrap_or(defaults.voice),
        language: text_at(map, "language")
            .filter(|v| !v.is_empty())
            .unwrap_or(defaults.language),
        speed,
        providers,
    }
}

fn parse_permissions(raw: Option<&Value>) -> Permissions {
    let mut permissions = Permissions::default();
    let Some(Value::Object(map)) = raw else {
        return permissions;
    };
    if let Some(Value::Object(tools)) = map.get("tools") {
        for (name, rule) in tools {
            if valid_tool_rule(rule) {
                permissions.tools.insert(name.clone(), rule.clone());
            } else {
                log_warn(&format!(
                    "[config] ignoring invalid value for \"permissions.tools.{name}\": using the default"
                ));
            }
        }
    }
    if let Some(exec) = object_at(map, "exec") {
        permissions.exec.ask = string_list(exec.get("ask"));
        permissions.exec.deny = string_list(exec.get("deny"));
    }
    permissions
}

fn string_list(raw: Option<&Value>) -> Vec<String> {
    match raw {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect(),
        _ => Vec::new(),
    }
}

/// A rule is `ask`, `deny`, or an object keyed by action with an optional `*` default.
fn valid_tool_rule(rule: &Value) -> bool {
    match rule {
        Value::String(value) => value == "ask" || value == "deny",
        Value::Object(map) => map
            .values()
            .all(|value| matches!(value.as_str(), Some("auto") | Some("ask") | Some("deny"))),
        _ => false,
    }
}
