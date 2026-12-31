//! What a connector knows about the providers whose sources it can read. The data shape matches
//! `providers.json`: importing a credential stores the entry so startup resolves it like any
//! other provider.

use std::collections::BTreeMap;
use std::sync::LazyLock;

use crate::llm::CatalogEntry;

use super::types::ProviderEntry;

const LABELS: &[(&str, &str)] = &[
    ("openai", "OpenAI"),
    ("anthropic", "Anthropic"),
    ("deepseek", "DeepSeek"),
    ("openrouter", "OpenRouter"),
    ("zai", "Z.ai"),
    ("zai-coding-plan", "Z.ai Coding Plan"),
    ("nvidia", "NVIDIA"),
    ("fireworks-ai", "Fireworks"),
    ("baseten", "Baseten"),
    ("alibaba", "Alibaba DashScope"),
    ("qwen-cloud", "Qwen Cloud"),
    ("opencode", "OpenCode Go"),
    ("opencode-zen", "OpenCode Zen"),
    ("xai", "Grok"),
    ("codex", "Codex"),
];

const ALIASES: &[(&str, &str)] = &[("qwen-code", "qwen-cloud"), ("grok", "xai")];

fn plain(label: &str, base_url: &str, api: &str, api_key_env: &str) -> ProviderEntry {
    ProviderEntry {
        label: label.to_owned(),
        base_url: base_url.to_owned(),
        api: api.to_owned(),
        api_key_env: api_key_env.to_owned(),
        models: None,
        headers: None,
        models_query: None,
    }
}

fn providers() -> &'static BTreeMap<&'static str, ProviderEntry> {
    static PROVIDERS: LazyLock<BTreeMap<&'static str, ProviderEntry>> = LazyLock::new(|| {
        let mut map = BTreeMap::new();
        let mut add = |id: &'static str, entry: ProviderEntry| {
            map.insert(id, entry);
        };
        add(
            "openai",
            plain(
                "OpenAI",
                "https://api.openai.com/v1",
                "openai-completions",
                "OPENAI_API_KEY",
            ),
        );
        add(
            "anthropic",
            plain(
                "Anthropic",
                "https://api.anthropic.com/v1",
                "anthropic-messages",
                "ANTHROPIC_API_KEY",
            ),
        );
        add(
            "deepseek",
            plain(
                "DeepSeek",
                "https://api.deepseek.com/v1",
                "openai-completions",
                "DEEPSEEK_API_KEY",
            ),
        );
        add(
            "openrouter",
            plain(
                "OpenRouter",
                "https://openrouter.ai/api/v1",
                "openai-completions",
                "OPENROUTER_API_KEY",
            ),
        );
        add(
            "zai",
            plain(
                "Z.ai",
                "https://api.z.ai/api/paas/v4",
                "openai-completions",
                "ZAI_API_KEY",
            ),
        );
        add(
            "zai-coding-plan",
            plain(
                "Z.ai Coding Plan",
                "https://api.z.ai/api/coding/paas/v4",
                "openai-completions",
                "ZAI_CODING_PLAN_API_KEY",
            ),
        );
        add(
            "nvidia",
            plain(
                "NVIDIA",
                "https://integrate.api.nvidia.com/v1",
                "openai-completions",
                "NVIDIA_API_KEY",
            ),
        );
        add(
            "fireworks-ai",
            plain(
                "Fireworks",
                "https://api.fireworks.ai/inference/v1",
                "openai-completions",
                "FIREWORKS_API_KEY",
            ),
        );
        add(
            "baseten",
            plain(
                "Baseten",
                "https://inference.baseten.co/v1",
                "openai-completions",
                "BASETEN_API_KEY",
            ),
        );
        add(
            "alibaba",
            plain(
                "Alibaba DashScope",
                "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
                "openai-completions",
                "DASHSCOPE_API_KEY",
            ),
        );
        add(
            "qwen-cloud",
            plain(
                "Qwen Cloud",
                "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
                "openai-completions",
                "QWEN_API_KEY",
            ),
        );
        add(
            "opencode",
            plain(
                "OpenCode Go",
                "https://opencode.ai/zen/go/v1",
                "openai-completions",
                "OPENCODE_GO_API_KEY",
            ),
        );
        add(
            "opencode-zen",
            plain(
                "OpenCode Zen",
                "https://opencode.ai/inference/openai/v1",
                "openai-completions",
                "OPENCODE_ZEN_API_KEY",
            ),
        );
        add(
            "xai",
            plain(
                "Grok",
                "https://api.x.ai/v1",
                "openai-completions",
                "XAI_API_KEY",
            ),
        );
        let mut codex = plain(
            "Codex",
            "https://chatgpt.com/backend-api/codex",
            "openai-responses",
            "OPENAI_ACCESS_TOKEN",
        );
        let mut headers = BTreeMap::new();
        headers.insert("originator".to_owned(), "codex_cli_rs".to_owned());
        headers.insert(
            "chatgpt-account-id".to_owned(),
            "$CHATGPT_ACCOUNT_ID".to_owned(),
        );
        codex.headers = Some(headers);
        codex.models_query = Some("client_version=$CODEX_CLIENT_VERSION".to_owned());
        add("codex", codex);
        map
    });
    &PROVIDERS
}

pub fn provider_id_of(origins_id: &str) -> String {
    ALIASES
        .iter()
        .find(|(alias, _)| *alias == origins_id)
        .map(|(_, target)| (*target).to_owned())
        .unwrap_or_else(|| origins_id.to_owned())
}

/// The entry stored in the installation, or nothing if the product does not know where to point it.
pub fn provider_for(id: &str) -> Option<ProviderEntry> {
    providers().get(provider_id_of(id).as_str()).cloned()
}

/// The visible name of a source, even if the product does not know how to point to it.
pub fn label_of(id: &str) -> String {
    let provider = provider_id_of(id);
    LABELS
        .iter()
        .find(|(key, _)| *key == provider.as_str())
        .map(|(_, label)| (*label).to_owned())
        .unwrap_or(provider)
}

pub fn catalog_entry(entry: &ProviderEntry) -> CatalogEntry {
    CatalogEntry {
        api: entry.api.clone(),
        base_url: entry.base_url.clone(),
        api_key_env: entry.api_key_env.clone(),
        headers: entry.headers.clone(),
        models: entry.models.clone(),
        decision_models: None,
        models_query: entry.models_query.clone(),
    }
}
