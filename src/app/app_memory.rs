//! Memory search runtime snapshot derived from config and persisted search choices.
use crate::app::app_state::AppState;
use crate::app::settings::{
    MemoryChoice, MemoryEmbedderSnapshot, MemoryRerankerSnapshot, SearchChoice,
};
use crate::config::{
    Config, EmbeddingProvider, Embeddings, Reranker as RerankerConfig, RerankerProvider,
};

fn merge_provider(current: &str, override_value: Option<&str>, allowed: &[&str]) -> String {
    override_value
        .map(str::trim)
        .map(str::to_ascii_lowercase)
        .filter(|value| allowed.contains(&value.as_str()))
        .unwrap_or_else(|| current.to_owned())
}

/// The effective embedding configuration: config file merged with the live search choice.
pub fn effective_embeddings(config: &Config, choice: &SearchChoice) -> Embeddings {
    let mut out = config.embeddings.clone();
    if let Some(entry) = &choice.embedder {
        let provider = match merge_provider(
            match out.provider {
                EmbeddingProvider::Local => "local",
                EmbeddingProvider::Http => "http",
                EmbeddingProvider::Auto => "auto",
            },
            entry.provider.as_deref(),
            &["local", "http", "auto"],
        )
        .as_str()
        {
            "local" => EmbeddingProvider::Local,
            "http" => EmbeddingProvider::Http,
            _ => EmbeddingProvider::Auto,
        };
        out.provider = provider;
        if let Some(value) = &entry.base_url {
            out.base_url = value.clone();
        }
        if let Some(value) = &entry.model {
            out.model = value.clone();
        }
        if let Some(value) = &entry.api_key {
            out.api_key = value.clone();
        }
    }
    out
}

/// The effective reranker configuration: config file merged with the live search choice.
pub fn effective_reranker(config: &Config, choice: &SearchChoice) -> RerankerConfig {
    let mut out = config.reranker.clone();
    if let Some(entry) = &choice.reranker {
        let provider = match merge_provider(
            match out.provider {
                RerankerProvider::Local => "local",
                RerankerProvider::Http => "http",
                RerankerProvider::Auto => "auto",
                RerankerProvider::Off => "off",
            },
            entry.provider.as_deref(),
            &["local", "http", "auto", "off"],
        )
        .as_str()
        {
            "local" => RerankerProvider::Local,
            "http" => RerankerProvider::Http,
            "off" => RerankerProvider::Off,
            _ => RerankerProvider::Auto,
        };
        out.provider = provider;
        if let Some(value) = &entry.base_url {
            out.base_url = value.clone();
        }
        if let Some(value) = &entry.model {
            out.model = value.clone();
        }
        if let Some(value) = &entry.api_key {
            out.api_key = value.clone();
        }
    }
    out
}

fn local_embedding_wanted(config: &Embeddings) -> bool {
    match config.provider {
        EmbeddingProvider::Http => false,
        EmbeddingProvider::Local => true,
        EmbeddingProvider::Auto => config.base_url.trim().is_empty(),
    }
}

fn local_reranker_wanted(config: &RerankerConfig) -> bool {
    match config.provider {
        RerankerProvider::Off | RerankerProvider::Http => false,
        RerankerProvider::Local => true,
        RerankerProvider::Auto => config.base_url.trim().is_empty(),
    }
}

/// Local model ids that startup provisioning should download, if the effective choice is local.
pub fn local_memory_models(
    config: &Config,
    choice: &SearchChoice,
) -> (Option<String>, Option<String>) {
    let embeddings = effective_embeddings(config, choice);
    let embedder = local_embedding_wanted(&embeddings).then(|| {
        let model = embeddings.model.trim();
        if model.is_empty() {
            crate::memory::DEFAULT_EMBEDDING_MODEL.to_owned()
        } else {
            model.to_owned()
        }
    });
    let reranker_cfg = effective_reranker(config, choice);
    let reranker = local_reranker_wanted(&reranker_cfg).then(|| {
        let model = reranker_cfg.model.trim();
        if model.is_empty() {
            crate::memory::DEFAULT_RERANKER_MODEL.to_owned()
        } else {
            model.to_owned()
        }
    });
    (embedder, reranker)
}

fn embedder_snapshot(config: &Config, state: &AppState) -> MemoryEmbedderSnapshot {
    let choice = state.search_choice.embedder.as_ref();
    let provider = choice
        .and_then(|entry| entry.provider.as_deref())
        .unwrap_or(match config.embeddings.provider {
            EmbeddingProvider::Http => "http",
            EmbeddingProvider::Local | EmbeddingProvider::Auto => "auto",
        });
    let base_url = choice
        .and_then(|entry| entry.base_url.clone())
        .unwrap_or_else(|| config.embeddings.base_url.clone());
    let model = choice
        .and_then(|entry| entry.model.clone())
        .unwrap_or_else(|| config.embeddings.model.clone());
    let api_key = choice
        .and_then(|entry| entry.api_key.clone())
        .unwrap_or_else(|| config.embeddings.api_key.clone());
    let is_http = provider == "http" || (provider == "auto" && !base_url.trim().is_empty());
    MemoryEmbedderSnapshot {
        provider: if is_http {
            "http".to_owned()
        } else {
            "local".to_owned()
        },
        base_url: base_url.trim().to_owned(),
        model: model.trim().to_owned(),
        has_key: !api_key.trim().is_empty(),
    }
}

fn reranker_snapshot(config: &Config, state: &AppState) -> MemoryRerankerSnapshot {
    let choice = state.search_choice.reranker.as_ref();
    let provider = choice
        .and_then(|entry| entry.provider.as_deref())
        .unwrap_or(match config.reranker.provider {
            RerankerProvider::Http => "http",
            RerankerProvider::Off => "off",
            RerankerProvider::Local | RerankerProvider::Auto => "auto",
        });
    let base_url = choice
        .and_then(|entry| entry.base_url.clone())
        .unwrap_or_else(|| config.reranker.base_url.clone());
    let model = choice
        .and_then(|entry| entry.model.clone())
        .unwrap_or_else(|| config.reranker.model.clone());
    let api_key = choice
        .and_then(|entry| entry.api_key.clone())
        .unwrap_or_else(|| config.reranker.api_key.clone());
    let normalized = if provider == "off" {
        "off"
    } else if provider == "http" || (provider == "auto" && !base_url.trim().is_empty()) {
        "http"
    } else {
        "local"
    };
    MemoryRerankerSnapshot {
        provider: normalized.to_owned(),
        base_url: base_url.trim().to_owned(),
        model: model.trim().to_owned(),
        has_key: !api_key.trim().is_empty(),
    }
}

/// Snapshot shown by the live settings read path for semantic search.
pub fn memory_settings_snapshot(config: &Config, state: &AppState) -> MemoryChoice {
    MemoryChoice {
        embedder: embedder_snapshot(config, state),
        reranker: reranker_snapshot(config, state),
    }
}

/// Model id of the local embedder, if the effective provider runs locally.
pub fn local_embedding_model(config: &Config, state: &AppState, default_model: &str) -> String {
    let snapshot = embedder_snapshot(config, state);
    if snapshot.provider == "http" {
        return String::new();
    }
    let configured = snapshot.model.trim();
    if configured.is_empty() {
        default_model.to_owned()
    } else {
        configured.to_owned()
    }
}

/// Model id of the local reranker, if the effective provider runs locally.
pub fn local_reranker_model(config: &Config, state: &AppState, default_model: &str) -> String {
    let snapshot = reranker_snapshot(config, state);
    if snapshot.provider != "local" {
        return String::new();
    }
    let configured = snapshot.model.trim();
    if configured.is_empty() {
        default_model.to_owned()
    } else {
        configured.to_owned()
    }
}
