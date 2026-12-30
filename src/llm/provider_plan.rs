//! Resolves a model reference and optional manual overrides into one concrete provider plan:
//! endpoint, dialect, credential lookup and the binding that can re-read it at use time.
use std::collections::BTreeMap;

use super::catalog::{
    CatalogEntry, ProviderCatalog, builtin_catalog, normalize_base_url, split_model_id,
    with_env_headers,
};
use super::credentials::{
    credential_env, has_credential, has_credential_source, is_endpoint_bound,
};
use super::provider_kind::{ProviderKind, pick_kind};
use super::providers::ProviderError;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProviderOptions {
    pub name: Option<String>,
    pub base_url: Option<String>,
    pub api_key: Option<String>,
    pub model: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderBinding {
    pub provider: String,
    pub endpoint_bound: bool,
    pub headers_template: Option<BTreeMap<String, String>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedPlan {
    pub kind: ProviderKind,
    pub provider: String,
    pub model_id: String,
    pub base_url: String,
    pub api_key: String,
    pub api_key_env: Option<String>,
    pub headers: Option<BTreeMap<String, String>>,
    pub binding: Option<ProviderBinding>,
}

pub struct ProviderContext<'a> {
    pub env: &'a (dyn Fn(&str) -> Option<String> + Sync),
    pub use_registry: bool,
}

impl<'a> ProviderContext<'a> {
    pub fn new(env: &'a (dyn Fn(&str) -> Option<String> + Sync)) -> Self {
        ProviderContext {
            env,
            use_registry: true,
        }
    }
}

fn entry_for(catalog: &ProviderCatalog, name: &str) -> Option<CatalogEntry> {
    if let Some(entry) = crate::llm::catalog::keyed_provider_entry(name) {
        return Some(entry);
    }
    if let Some(entry) = catalog.get(name)
        && (entry.api_key_env != crate::llm::credentials::KEYED_API_KEY
            || crate::llm::catalog::is_keyed_provider(name))
    {
        return Some(entry.clone());
    }
    builtin_catalog().get(name).cloned()
}

fn env_lookup<'a>(
    base: &'a dyn Fn(&str) -> Option<String>,
    extra: &'a BTreeMap<String, String>,
    blocked: bool,
) -> impl Fn(&str) -> Option<String> + 'a {
    move |name: &str| {
        if blocked {
            return None;
        }
        extra
            .get(name)
            .cloned()
            .or_else(|| base(name))
            .filter(|value| !value.is_empty())
    }
}

pub fn resolve_provider_plan(
    opts: &ProviderOptions,
    catalog: &ProviderCatalog,
    ctx: &ProviderContext<'_>,
) -> Result<ResolvedPlan, ProviderError> {
    let env = ctx.env;
    let (prefix, id) = split_model_id(&opts.model);
    let manual_name = opts.name.as_deref().map(str::trim).unwrap_or("");
    let has_manual_base = opts
        .base_url
        .as_deref()
        .is_some_and(|value| !value.trim().is_empty());
    let has_manual_key = opts
        .api_key
        .as_deref()
        .is_some_and(|value| !value.trim().is_empty());

    if let Some(prefix) = prefix.as_deref()
        && let Some(entry) = entry_for(catalog, prefix)
    {
        if entry.api != "openai-completions" && entry.api != "openai-responses" {
            return Err(ProviderError::UnsupportedApi {
                api: entry.api.clone(),
                provider: prefix.to_owned(),
            });
        }
        let source_registered = ctx.use_registry && has_credential_source(prefix);
        let source_active = source_registered && !has_manual_key;
        let entry_base = entry.base_url.trim();
        if source_active
            && has_manual_base
            && normalize_base_url(opts.base_url.as_deref().unwrap_or(""))
                != normalize_base_url(entry_base)
        {
            return Err(ProviderError::CredentialBound(prefix.to_owned()));
        }
        let extra = if source_active {
            BTreeMap::new()
        } else if ctx.use_registry {
            credential_env(prefix)
        } else {
            BTreeMap::new()
        };
        let lookup = env_lookup(env, &extra, source_active);
        let fallback_base = lookup("BASE_URL").unwrap_or_default();
        let base_url = if source_active {
            entry_base.to_owned()
        } else if has_manual_base {
            opts.base_url.as_deref().unwrap_or("").trim().to_owned()
        } else if entry_base.is_empty() {
            fallback_base
        } else {
            entry_base.to_owned()
        };
        let base_url = normalize_base_url(&base_url);
        let key = if has_manual_key {
            opts.api_key.as_deref().unwrap_or("").trim().to_owned()
        } else if entry.api_key_env.is_empty() {
            String::new()
        } else {
            lookup(&entry.api_key_env).unwrap_or_default()
        };
        let key = if key.trim().is_empty() && !has_manual_key && !source_active {
            lookup("API_KEY").unwrap_or_default()
        } else {
            key
        };
        let kind = if entry.api == "openai-responses" {
            ProviderKind::OpenaiResponses
        } else {
            pick_kind(
                if manual_name.is_empty() {
                    prefix
                } else {
                    manual_name
                },
                &base_url,
            )
        };
        let headers = if source_active {
            entry.headers.clone()
        } else {
            with_env_headers(entry.headers.as_ref(), |name| lookup(name))
        };
        let binding = (!has_manual_key && ctx.use_registry && has_credential(prefix)).then(|| {
            ProviderBinding {
                provider: prefix.to_owned(),
                endpoint_bound: is_endpoint_bound(prefix),
                headers_template: entry.headers,
            }
        });
        return Ok(ResolvedPlan {
            kind,
            provider: prefix.to_owned(),
            model_id: id,
            base_url,
            api_key: key.trim().to_owned(),
            api_key_env: (!entry.api_key_env.is_empty()).then_some(entry.api_key_env),
            headers,
            binding,
        });
    }

    let manual_base = opts.base_url.as_deref().map(str::trim).unwrap_or("");
    let manual_key = opts.api_key.as_deref().map(str::trim).unwrap_or("");
    let effective_name = if manual_name.is_empty() {
        prefix
            .clone()
            .unwrap_or_else(|| "openai-compatible".to_owned())
    } else {
        manual_name.to_owned()
    };
    let effective_model_id = match &prefix {
        Some(prefix) if manual_name.is_empty() || prefix == manual_name => id,
        _ => opts.model.trim().to_owned(),
    };
    let base_url = if manual_base.is_empty() {
        env("BASE_URL")
            .map(|value| value.trim().to_owned())
            .unwrap_or_default()
    } else {
        manual_base.to_owned()
    };
    let kind = pick_kind(&effective_name, &base_url);
    let binding =
        (!has_manual_key && ctx.use_registry && has_credential(&effective_name)).then(|| {
            ProviderBinding {
                provider: effective_name.clone(),
                endpoint_bound: is_endpoint_bound(&effective_name),
                headers_template: None,
            }
        });
    let key = if has_manual_key {
        manual_key.to_owned()
    } else {
        let mut extra = BTreeMap::new();
        if ctx.use_registry {
            extra = credential_env(&effective_name);
        }
        let lookup = env_lookup(env, &extra, false);
        lookup("API_KEY").unwrap_or_default()
    };
    Ok(ResolvedPlan {
        kind,
        provider: effective_name,
        model_id: effective_model_id,
        base_url: normalize_base_url(&base_url),
        api_key: key.trim().to_owned(),
        api_key_env: None,
        headers: None,
        binding,
    })
}
