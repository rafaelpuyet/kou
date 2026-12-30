// Configuration data shapes: `kou.config.json` parsed tolerantly into typed values.
use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::model_profiles::{ModelProfiles, normalize_model_profiles};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelDecisionTarget {
    pub provider: String,
    pub model: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExecPermissions {
    pub ask: Vec<String>,
    pub deny: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Permissions {
    /// Per-tool rule: a legacy string for the whole tool, or an object keyed by action.
    pub tools: BTreeMap<String, Value>,
    pub exec: ExecPermissions,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemoryLimits {
    #[serde(rename = "userCharLimit")]
    pub user_char_limit: u64,
    #[serde(rename = "memoryCharLimit")]
    pub memory_char_limit: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EmbeddingProvider {
    Local,
    Http,
    Auto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Embeddings {
    #[serde(rename = "baseUrl")]
    pub base_url: String,
    pub model: String,
    #[serde(rename = "apiKey")]
    pub api_key: String,
    pub provider: EmbeddingProvider,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RerankerProvider {
    Local,
    Http,
    Auto,
    Off,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Reranker {
    #[serde(rename = "baseUrl")]
    pub base_url: String,
    pub model: String,
    #[serde(rename = "apiKey")]
    pub api_key: String,
    pub provider: RerankerProvider,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VoiceFormat {
    Mp3,
    Wav,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VoiceProvider {
    pub command: String,
    pub args: Vec<String>,
    pub format: VoiceFormat,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Voice {
    pub provider: String,
    pub voice: String,
    pub language: String,
    pub speed: f64,
    pub providers: BTreeMap<String, VoiceProvider>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Subagents {
    #[serde(rename = "ttlHours")]
    pub ttl_hours: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub model_profiles: ModelProfiles,
    /// Global decision model for codemode `classify`; never a chat model.
    pub decision_model: ModelDecisionTarget,
    /// Context window fallback in tokens when the model catalog carries none.
    pub context_window: Option<u64>,
    /// Compaction threshold as a fraction of the context window.
    pub compaction_threshold: f64,
    pub data_dir: String,
    pub memory_dir: String,
    pub timezone: String,
    pub permissions: Permissions,
    pub memory: MemoryLimits,
    pub embeddings: Embeddings,
    pub subagents: Subagents,
    pub reranker: Reranker,
    pub voice: Voice,
    /// Keys the typed schema does not model (`gateway`, `curator`, `review`, `mcp`) kept as read.
    #[serde(skip)]
    pub raw_extras: Map<String, Value>,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            model_profiles: normalize_model_profiles(None),
            decision_model: ModelDecisionTarget {
                provider: String::new(),
                model: String::new(),
            },
            context_window: None,
            compaction_threshold: 0.8,
            data_dir: "./data".to_owned(),
            memory_dir: "memory".to_owned(),
            timezone: String::new(),
            permissions: Permissions::default(),
            memory: MemoryLimits {
                user_char_limit: 1375,
                memory_char_limit: 2200,
            },
            embeddings: Embeddings {
                base_url: String::new(),
                model: String::new(),
                api_key: String::new(),
                provider: EmbeddingProvider::Auto,
            },
            subagents: Subagents { ttl_hours: 8 },
            reranker: Reranker {
                base_url: String::new(),
                model: String::new(),
                api_key: String::new(),
                provider: RerankerProvider::Auto,
            },
            voice: Voice {
                provider: "phonon".to_owned(),
                voice: String::new(),
                language: "en".to_owned(),
                speed: 1.0,
                providers: BTreeMap::new(),
            },
            raw_extras: Map::new(),
        }
    }
}
