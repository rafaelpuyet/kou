//! Validation of live settings patches: strict keys and values, errors match the client copy.
use serde_json::{Map, Value};

#[derive(Debug, Clone, Default)]
pub struct OpenAiPatch {
    pub base_url: Option<String>,
    pub api_key: Option<String>,
    pub model: Option<String>,
    pub voice: Option<String>,
    pub format: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct VoicePatch {
    pub provider: Option<String>,
    pub voice: Option<String>,
    pub language: Option<String>,
    pub speed: Option<f64>,
    pub engines: Option<Vec<(String, Value)>>,
    pub openai: Option<OpenAiPatch>,
}

#[derive(Debug, Clone, Default)]
pub struct SttPatch {
    pub provider: Option<String>,
    pub language: Option<String>,
    pub model: Option<String>,
    pub base_url: Option<String>,
    pub api_key: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct MemoryEntryPatch {
    pub provider: Option<String>,
    pub base_url: Option<String>,
    pub model: Option<String>,
    pub api_key: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct MemoryPatch {
    pub embedder: Option<MemoryEntryPatch>,
    pub reranker: Option<MemoryEntryPatch>,
}

#[derive(Debug, Clone, Default)]
pub struct SettingsPatch {
    pub voice: Option<VoicePatch>,
    pub stt: Option<SttPatch>,
    pub memory: Option<MemoryPatch>,
    pub compaction_threshold: Option<f64>,
    pub telemetry: Option<bool>,
}

pub struct CurrentVoice {
    pub provider: String,
    pub provider_names: Vec<String>,
}

pub struct CurrentMemory {
    pub embedder_provider: String,
    pub embedder_base_url: String,
    pub embedder_model: String,
    pub reranker_provider: String,
    pub reranker_base_url: String,
    pub reranker_model: String,
}

fn object(value: &Value) -> Option<&Map<String, Value>> {
    value.as_object()
}

fn unknown_keys(object: &Map<String, Value>, allowed: &[&str]) -> Vec<String> {
    object
        .keys()
        .filter(|key| !allowed.contains(&key.as_str()))
        .cloned()
        .collect()
}

fn text_field(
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
    match object.get(key) {
        None => Ok(None),
        Some(Value::String(text)) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                Err(format!("{label} has to be text"))
            } else {
                Ok(Some(trimmed.to_owned()))
            }
        }
        Some(_) => Err(format!("{label} has to be text")),
    }
}

fn validate_openai(raw: &Value) -> Result<OpenAiPatch, String> {
    let Some(object) = object(raw) else {
        return Err("voice.openai has to be an object".to_owned());
    };
    let unknown = unknown_keys(object, &["baseUrl", "apiKey", "model", "voice", "format"]);
    if !unknown.is_empty() {
        return Err(format!(
            "voice.openai: unknown field {}",
            unknown.join(", ")
        ));
    }
    let mut patch = OpenAiPatch {
        base_url: text_field(object, "baseUrl", "voice.openai.baseUrl")?,
        api_key: text_field(object, "apiKey", "voice.openai.apiKey")?,
        model: text_field(object, "model", "voice.openai.model")?,
        voice: text_field(object, "voice", "voice.openai.voice")?,
        format: None,
    };
    if let Some(format) = object.get("format") {
        match format.as_str() {
            Some("mp3") => patch.format = Some("mp3".to_owned()),
            Some("wav") => patch.format = Some("wav".to_owned()),
            _ => return Err("voice.openai.format has to be \"mp3\" or \"wav\"".to_owned()),
        }
    }
    Ok(patch)
}

fn validate_engine(raw: &Value) -> Result<(String, Value), String> {
    let Some(engine) = object(raw) else {
        return Err("voice.engine has to be an object".to_owned());
    };
    let name = engine
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_owned();
    let command = engine
        .get("command")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_owned();
    let format = match engine.get("format").and_then(Value::as_str) {
        Some("mp3") => "mp3",
        Some("wav") => "wav",
        _ => "",
    };
    if engine
        .keys()
        .any(|key| !["name", "command", "format", "args"].contains(&key.as_str()))
    {
        return Err("voice.engine: unknown field".to_owned());
    }
    let Some(args) = engine.get("args").and_then(Value::as_array) else {
        return Err("voice.engine.args has to be an array of strings".to_owned());
    };
    if !args.iter().all(Value::is_string) {
        return Err("voice.engine.args has to be an array of strings".to_owned());
    }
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
    if !args
        .iter()
        .any(|arg| arg.as_str().is_some_and(|text| text.contains("{output}")))
    {
        return Err("voice.engine.args has to include {output}".to_owned());
    }
    let mut stored = Map::new();
    stored.insert("command".to_owned(), Value::String(command));
    stored.insert("args".to_owned(), Value::Array(args.clone()));
    stored.insert("format".to_owned(), Value::String(format.to_owned()));
    Ok((name, Value::Object(stored)))
}

pub fn validate_voice(raw: &Value, current: &CurrentVoice) -> Result<VoicePatch, String> {
    let Some(object) = object(raw) else {
        return Err("voice has to be an object".to_owned());
    };
    let unknown = unknown_keys(
        object,
        &["provider", "voice", "language", "speed", "engine", "openai"],
    );
    if !unknown.is_empty() {
        return Err(format!("voice: unknown field {}", unknown.join(", ")));
    }
    let mut patch = VoicePatch {
        provider: required_text(object, "provider", "voice.provider")?,
        voice: text_field(object, "voice", "voice.voice")?,
        language: required_text(object, "language", "voice.language")?,
        ..Default::default()
    };
    if let Some(speed) = object.get("speed") {
        match speed.as_f64() {
            Some(value) if value.is_finite() && (0.5..=3.0).contains(&value) => {
                patch.speed = Some(value)
            }
            _ => return Err("voice.speed has to be a number between 0.5 and 3".to_owned()),
        }
    }
    if let Some(openai) = object.get("openai") {
        patch.openai = Some(validate_openai(openai)?);
    }
    if let Some(engine) = object.get("engine") {
        patch.engines = Some(vec![validate_engine(engine)?]);
    }
    let next_provider = patch
        .provider
        .clone()
        .unwrap_or_else(|| current.provider.clone());
    let mut available: Vec<String> = vec!["phonon".to_owned(), "openai".to_owned()];
    available.extend(current.provider_names.iter().cloned());
    if let Some(engines) = &patch.engines {
        available.extend(engines.iter().map(|(name, _)| name.clone()));
    }
    if !available.iter().any(|name| name == &next_provider) {
        return Err(format!(
            "unknown voice engine \"{next_provider}\" (use \"phonon\", \"openai\" or one of voice.providers)"
        ));
    }
    Ok(patch)
}

pub fn validate_stt(raw: &Value) -> Result<SttPatch, String> {
    let Some(object) = object(raw) else {
        return Err("stt has to be an object".to_owned());
    };
    let unknown = unknown_keys(
        object,
        &["provider", "language", "model", "baseUrl", "apiKey"],
    );
    if !unknown.is_empty() {
        return Err(format!("stt: unknown field {}", unknown.join(", ")));
    }
    let mut patch = SttPatch::default();
    if let Some(provider) = object.get("provider") {
        let Some(provider) = provider.as_str() else {
            return Err("stt.provider has to be text".to_owned());
        };
        let provider = provider.trim();
        if !["local", "openai", "auto"].contains(&provider) {
            return Err(format!(
                "unknown transcription provider \"{provider}\" (expected local, openai or auto)"
            ));
        }
        patch.provider = Some(provider.to_owned());
    }
    patch.language = text_field(object, "language", "stt.language")?;
    patch.model = text_field(object, "model", "stt.model")?;
    patch.base_url = text_field(object, "baseUrl", "stt.baseUrl")?;
    patch.api_key = text_field(object, "apiKey", "stt.apiKey")?;
    Ok(patch)
}

fn validate_memory_entry(
    raw: &Value,
    kind: &str,
    provider: &str,
    base_url: &str,
    model: &str,
) -> Result<MemoryEntryPatch, String> {
    let Some(object) = object(raw) else {
        return Err(format!("memory.{kind} has to be an object"));
    };
    let unknown = unknown_keys(object, &["provider", "baseUrl", "model", "apiKey"]);
    if !unknown.is_empty() {
        return Err(format!(
            "memory.{kind}: unknown field {}",
            unknown.join(", ")
        ));
    }
    let mut patch = MemoryEntryPatch::default();
    if let Some(value) = object.get("provider") {
        let Some(text) = value.as_str() else {
            return Err(format!("memory.{kind}.provider has to be text"));
        };
        let text = text.trim();
        if kind == "embedder" {
            if !["local", "http"].contains(&text) {
                return Err(format!(
                    "unknown embedder provider \"{text}\" (expected local or http; embeddings stay on)"
                ));
            }
        } else if !["local", "http", "off"].contains(&text) {
            return Err(format!(
                "unknown reranker provider \"{text}\" (expected local, http or off)"
            ));
        }
        patch.provider = Some(text.to_owned());
    }
    patch.base_url = text_field(object, "baseUrl", &format!("memory.{kind}.baseUrl"))?;
    patch.model = text_field(object, "model", &format!("memory.{kind}.model"))?;
    patch.api_key = text_field(object, "apiKey", &format!("memory.{kind}.apiKey"))?;
    let next_provider = patch.provider.as_deref().unwrap_or(provider);
    if next_provider == "http" {
        let next_base = patch.base_url.as_deref().unwrap_or(base_url);
        let next_model = patch.model.as_deref().unwrap_or(model);
        if next_base.is_empty() {
            return Err(format!(
                "memory.{kind}.baseUrl is required for the http provider"
            ));
        }
        if next_model.is_empty() {
            return Err(format!(
                "memory.{kind}.model is required for the http provider"
            ));
        }
    }
    Ok(patch)
}

pub fn validate_memory(raw: &Value, current: &CurrentMemory) -> Result<MemoryPatch, String> {
    let Some(object) = object(raw) else {
        return Err("memory has to be an object".to_owned());
    };
    let unknown = unknown_keys(object, &["embedder", "reranker"]);
    if !unknown.is_empty() {
        return Err(format!("memory: unknown field {}", unknown.join(", ")));
    }
    let mut patch = MemoryPatch::default();
    if let Some(embedder) = object.get("embedder") {
        patch.embedder = Some(validate_memory_entry(
            embedder,
            "embedder",
            &current.embedder_provider,
            &current.embedder_base_url,
            &current.embedder_model,
        )?);
    }
    if let Some(reranker) = object.get("reranker") {
        patch.reranker = Some(validate_memory_entry(
            reranker,
            "reranker",
            &current.reranker_provider,
            &current.reranker_base_url,
            &current.reranker_model,
        )?);
    }
    Ok(patch)
}

pub fn validate_telemetry(raw: &Value) -> Result<bool, String> {
    let Some(object) = object(raw) else {
        return Err("telemetry has to be an object".to_owned());
    };
    let unknown = unknown_keys(object, &["enabled"]);
    if !unknown.is_empty() {
        return Err(format!("telemetry: unknown field {}", unknown.join(", ")));
    }
    match object.get("enabled") {
        Some(Value::Bool(enabled)) => Ok(*enabled),
        _ => Err("telemetry.enabled has to be a boolean".to_owned()),
    }
}

pub fn validate_patch(
    body: &Value,
    voice: &CurrentVoice,
    memory: &CurrentMemory,
) -> Result<SettingsPatch, String> {
    let Some(object) = object(body) else {
        return Err("settings must be a JSON object".to_owned());
    };
    let live = ["voice", "stt", "memory", "compactionThreshold", "telemetry"];
    let unknown = unknown_keys(object, &live);
    if !unknown.is_empty() {
        return Err(format!(
            "only {} can be changed here; {} is not available",
            live.join(", "),
            unknown.join(", ")
        ));
    }
    let mut patch = SettingsPatch::default();
    if let Some(value) = object.get("voice") {
        patch.voice = Some(validate_voice(value, voice)?);
    }
    if let Some(value) = object.get("stt") {
        patch.stt = Some(validate_stt(value)?);
    }
    if let Some(value) = object.get("memory") {
        patch.memory = Some(validate_memory(value, memory)?);
    }
    if let Some(value) = object.get("compactionThreshold") {
        match value.as_f64() {
            Some(number) if number.is_finite() && (0.1..=0.95).contains(&number) => {
                patch.compaction_threshold = Some(number)
            }
            _ => {
                return Err(
                    "compactionThreshold has to be a number between 0.1 and 0.95".to_owned(),
                );
            }
        }
    }
    if let Some(value) = object.get("telemetry") {
        patch.telemetry = Some(validate_telemetry(value)?);
    }
    Ok(patch)
}
