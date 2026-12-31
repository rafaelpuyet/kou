//! Validation of live settings patches before anything is applied.
use std::collections::BTreeMap;

use serde_json::{Map, Value};

use super::snapshot::{MemoryChoice, VoiceRuntimeSettings};
use super::store::{
    EmbedderChoice, SearchChoice, SttChoice, VoiceChoice, VoiceEngineChoice, VoiceOpenAiChoice,
};

pub const STT_PROVIDERS: &[&str] = &["local", "openai", "auto"];

const VOICE_PATCH_KEYS: &[&str] = &["provider", "voice", "language", "speed", "engine", "openai"];
const OPENAI_PATCH_KEYS: &[&str] = &["baseUrl", "apiKey", "model", "voice", "format"];
const STT_PATCH_KEYS: &[&str] = &["provider", "language", "model", "baseUrl", "apiKey"];
const MEMORY_PATCH_KEYS: &[&str] = &["embedder", "reranker"];
const MEMORY_ENTRY_PATCH_KEYS: &[&str] = &["provider", "baseUrl", "model", "apiKey"];
const EMBEDDER_PROVIDERS: &[&str] = &["local", "http"];
const RERANKER_PROVIDERS: &[&str] = &["local", "http", "off"];

fn as_object<'a>(value: &'a Value, message: &str) -> Result<&'a Map<String, Value>, String> {
    value.as_object().ok_or_else(|| message.to_owned())
}

fn unknown_fields(object: &Map<String, Value>, allowed: &[&str]) -> Vec<String> {
    object
        .keys()
        .filter(|key| !allowed.contains(&key.as_str()))
        .cloned()
        .collect()
}

pub fn stt_provider_from_env(env: impl Fn(&str) -> Option<String>) -> String {
    let value = env("KOU_STT_PROVIDER")
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    if STT_PROVIDERS.contains(&value.as_str()) {
        value
    } else {
        "local".to_owned()
    }
}

fn trimmed_text(
    object: &Map<String, Value>,
    key: &str,
    label: &str,
) -> Result<Option<String>, String> {
    match object.get(key) {
        None => Ok(None),
        Some(Value::String(text)) => Ok(Some(text.trim().to_owned())),
        Some(_) => Err(format!("{label} has to be text")),
    }
}

fn required_text(
    object: &Map<String, Value>,
    key: &str,
    label: &str,
) -> Result<Option<String>, String> {
    match trimmed_text(object, key, label)? {
        Some(text) if text.is_empty() => Err(format!("{label} has to be text")),
        other => Ok(other),
    }
}

fn validate_openai_patch(raw: &Value) -> Result<VoiceOpenAiChoice, String> {
    let object = as_object(raw, "voice.openai has to be an object")?;
    let unknown = unknown_fields(object, OPENAI_PATCH_KEYS);
    if !unknown.is_empty() {
        return Err(format!(
            "voice.openai: unknown field {}",
            unknown.join(", ")
        ));
    }
    let mut out = VoiceOpenAiChoice {
        base_url: trimmed_text(object, "baseUrl", "voice.openai.baseUrl")?,
        api_key: trimmed_text(object, "apiKey", "voice.openai.apiKey")?,
        model: trimmed_text(object, "model", "voice.openai.model")?,
        voice: trimmed_text(object, "voice", "voice.openai.voice")?,
        format: None,
    };
    if let Some(format) = object.get("format") {
        match format.as_str() {
            Some(value) if value == "mp3" || value == "wav" => out.format = Some(value.to_owned()),
            _ => return Err("voice.openai.format has to be \"mp3\" or \"wav\"".to_owned()),
        }
    }
    Ok(out)
}

fn validate_engine(raw: &Value) -> Result<(String, VoiceEngineChoice), String> {
    let object = as_object(raw, "voice.engine has to be an object")?;
    let name = object
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_owned();
    let command = object
        .get("command")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_owned();
    let format = match object.get("format").and_then(Value::as_str) {
        Some("mp3") => "mp3",
        Some("wav") => "wav",
        _ => "",
    };
    if object
        .keys()
        .any(|key| !["name", "command", "format", "args"].contains(&key.as_str()))
    {
        return Err("voice.engine: unknown field".to_owned());
    }
    let args = match object.get("args") {
        Some(Value::Array(items)) if items.iter().all(Value::is_string) => items
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect(),
        _ => return Err("voice.engine.args has to be an array of strings".to_owned()),
    };
    if name.is_empty() || name == "phonon" || name == "openai" {
        return Err(
            "voice.engine.name has to be a name other than \"phonon\" or \"openai\"".to_owned(),
        );
    }
    if command.is_empty() {
        return Err("voice.engine.command is required".to_owned());
    }
    if format.is_empty() {
        return Err("voice.engine.format has to be \"mp3\" or \"wav\"".to_owned());
    }
    let args_vec: Vec<String> = args;
    if !args_vec.iter().any(|arg| arg.contains("{output}")) {
        return Err("voice.engine.args has to include {output}".to_owned());
    }
    Ok((
        name,
        VoiceEngineChoice {
            command,
            args: args_vec,
            format: format.to_owned(),
        },
    ))
}

pub fn validate_voice_patch(
    raw: &Value,
    current: &VoiceRuntimeSettings,
) -> Result<VoiceChoice, String> {
    let object = as_object(raw, "voice has to be an object")?;
    let unknown = unknown_fields(object, VOICE_PATCH_KEYS);
    if !unknown.is_empty() {
        return Err(format!("voice: unknown field {}", unknown.join(", ")));
    }
    let mut out = VoiceChoice::default();
    if object.contains_key("provider") {
        out.provider = required_text(object, "provider", "voice.provider")?;
    }
    if object.contains_key("voice") {
        out.voice = trimmed_text(object, "voice", "voice.voice")?;
    }
    if object.contains_key("language") {
        out.language = required_text(object, "language", "voice.language")?;
    }
    if let Some(speed) = object.get("speed") {
        let value = speed
            .as_f64()
            .filter(|value| value.is_finite() && (0.5..=3.0).contains(value))
            .ok_or_else(|| "voice.speed has to be a number between 0.5 and 3".to_owned())?;
        out.speed = Some(value);
    }
    if let Some(openai) = object.get("openai") {
        out.openai = Some(validate_openai_patch(openai)?);
    }
    if let Some(engine) = object.get("engine") {
        let (name, entry) = validate_engine(engine)?;
        let mut providers = BTreeMap::new();
        providers.insert(name, entry);
        out.providers = Some(providers);
    }
    let next_provider = out
        .provider
        .clone()
        .unwrap_or_else(|| current.provider.clone());
    let mut available: Vec<String> = vec!["phonon".to_owned(), "openai".to_owned()];
    available.extend(current.providers.keys().cloned());
    if let Some(providers) = &out.providers {
        available.extend(providers.keys().cloned());
    }
    if !available.contains(&next_provider) {
        return Err(format!(
            "unknown voice engine \"{next_provider}\" (use \"phonon\", \"openai\" or one of voice.providers)"
        ));
    }
    Ok(out)
}

pub fn validate_stt_patch(raw: &Value) -> Result<SttChoice, String> {
    let object = as_object(raw, "stt has to be an object")?;
    let unknown = unknown_fields(object, STT_PATCH_KEYS);
    if !unknown.is_empty() {
        return Err(format!("stt: unknown field {}", unknown.join(", ")));
    }
    let mut out = SttChoice::default();
    if let Some(provider) = object.get("provider") {
        let text = provider
            .as_str()
            .ok_or_else(|| "stt.provider has to be text".to_owned())?
            .trim()
            .to_owned();
        if !STT_PROVIDERS.contains(&text.as_str()) {
            return Err(format!(
                "unknown transcription provider \"{text}\" (expected local, openai or auto)"
            ));
        }
        out.provider = Some(text);
    }
    out.language = trimmed_text(object, "language", "stt.language")?;
    out.model = trimmed_text(object, "model", "stt.model")?;
    out.base_url = trimmed_text(object, "baseUrl", "stt.baseUrl")?;
    out.api_key = trimmed_text(object, "apiKey", "stt.apiKey")?;
    Ok(out)
}

fn validate_memory_entry(
    raw: &Value,
    kind: &str,
    current_provider: &str,
    current_base_url: &str,
    current_model: &str,
    reranker: bool,
) -> Result<EmbedderChoice, String> {
    let object = as_object(raw, &format!("memory.{kind} has to be an object"))?;
    let unknown = unknown_fields(object, MEMORY_ENTRY_PATCH_KEYS);
    if !unknown.is_empty() {
        return Err(format!(
            "memory.{kind}: unknown field {}",
            unknown.join(", ")
        ));
    }
    let mut out = EmbedderChoice::default();
    if let Some(provider) = object.get("provider") {
        let text = provider
            .as_str()
            .ok_or_else(|| format!("memory.{kind}.provider has to be text"))?
            .trim()
            .to_owned();
        let allowed = if reranker {
            RERANKER_PROVIDERS
        } else {
            EMBEDDER_PROVIDERS
        };
        if !allowed.contains(&text.as_str()) {
            let message = if reranker {
                format!("unknown reranker provider \"{text}\" (expected local, http or off)")
            } else {
                format!(
                    "unknown embedder provider \"{text}\" (expected local or http; embeddings stay on)"
                )
            };
            return Err(message);
        }
        out.provider = Some(text);
    }
    out.base_url = trimmed_text(object, "baseUrl", &format!("memory.{kind}.baseUrl"))?;
    out.model = trimmed_text(object, "model", &format!("memory.{kind}.model"))?;
    out.api_key = trimmed_text(object, "apiKey", &format!("memory.{kind}.apiKey"))?;
    let provider = out
        .provider
        .clone()
        .unwrap_or_else(|| current_provider.to_owned());
    if provider == "http" {
        let base_url = out
            .base_url
            .clone()
            .unwrap_or_else(|| current_base_url.to_owned());
        let model = out
            .model
            .clone()
            .unwrap_or_else(|| current_model.to_owned());
        if base_url.trim().is_empty() {
            return Err(format!(
                "memory.{kind}.baseUrl is required for the http provider"
            ));
        }
        if model.trim().is_empty() {
            return Err(format!(
                "memory.{kind}.model is required for the http provider"
            ));
        }
    }
    Ok(out)
}

pub fn validate_memory_patch(raw: &Value, current: &MemoryChoice) -> Result<SearchChoice, String> {
    let object = as_object(raw, "memory has to be an object")?;
    let unknown = unknown_fields(object, MEMORY_PATCH_KEYS);
    if !unknown.is_empty() {
        return Err(format!("memory: unknown field {}", unknown.join(", ")));
    }
    let mut out = SearchChoice::default();
    if let Some(embedder) = object.get("embedder") {
        out.embedder = Some(validate_memory_entry(
            embedder,
            "embedder",
            &current.embedder.provider,
            &current.embedder.base_url,
            &current.embedder.model,
            false,
        )?);
    }
    if let Some(reranker) = object.get("reranker") {
        out.reranker = Some(validate_memory_entry(
            reranker,
            "reranker",
            &current.reranker.provider,
            &current.reranker.base_url,
            &current.reranker.model,
            true,
        )?);
    }
    Ok(out)
}

pub fn validate_telemetry_patch(raw: &Value) -> Result<bool, String> {
    let object = as_object(raw, "telemetry has to be an object")?;
    let unknown = unknown_fields(object, &["enabled"]);
    if !unknown.is_empty() {
        return Err(format!("telemetry: unknown field {}", unknown.join(", ")));
    }
    object
        .get("enabled")
        .and_then(Value::as_bool)
        .ok_or_else(|| "telemetry.enabled has to be a boolean".to_owned())
}
