//! What a provider publishes about its models, their capabilities and the catalog requests.
use std::collections::BTreeMap;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::catalog::{CatalogEntry, ProviderCatalog, may_sign};
use super::credentials::resolve_credential;
use super::native::access::{client_disabled, client_models, official_client_for_options};
use super::native::client::NativeClient;
use super::opencode_zen::is_free_model;
use super::provider_plan::{ProviderContext, ProviderOptions, resolve_provider_plan};
use crate::connectors::ProbeTransport;
use crate::connectors::models::{ModelContext, published_model_rows};
use std::sync::Arc;

pub const MODEL_REASONING_LEVELS: [&str; 7] =
    ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
/// What an official client says about its models; undefined when it is off or could not say.
pub async fn official_client_catalog(client: &Arc<dyn NativeClient>) -> Option<Vec<CatalogModel>> {
    if client_disabled(client.as_ref()).is_some() {
        return None;
    }
    let models = client_models(client).await?;
    Some(
        models
            .into_iter()
            .map(|model| {
                let levels: Vec<String> = MODEL_REASONING_LEVELS
                    .iter()
                    .filter(|level| model.reasoning_levels.iter().any(|found| found == **level))
                    .map(|level| (*level).to_owned())
                    .collect();
                CatalogModel {
                    id: model.id,
                    context: model.context,
                    images: model.images,
                    audio: None,
                    video: None,
                    documents: None,
                    reasoning: (!levels.is_empty()).then_some(true),
                    reasoning_levels: (!levels.is_empty()).then_some(levels),
                    free: None,
                }
            })
            .collect(),
    )
}

const CAPABILITY_ATTEMPTS: usize = 3;
const CAPABILITY_RETRY_DELAY_MS: u64 = 200;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogModel {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub images: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub video: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub documents: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_levels: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub free: Option<bool>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelCapabilities {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vision: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub video: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub documents: Option<bool>,
}

impl ModelCapabilities {
    pub const FIELDS: [&'static str; 4] = ["vision", "audio", "video", "documents"];

    pub fn is_empty(&self) -> bool {
        Self::FIELDS.iter().all(|field| self.get(field).is_none())
    }

    pub fn get(&self, field: &str) -> Option<bool> {
        match field {
            "vision" => self.vision,
            "audio" => self.audio,
            "video" => self.video,
            "documents" => self.documents,
            _ => None,
        }
    }

    pub fn set(&mut self, field: &str, value: Option<bool>) {
        match field {
            "vision" => self.vision = value,
            "audio" => self.audio = value,
            "video" => self.video = value,
            "documents" => self.documents = value,
            _ => {}
        }
    }

    pub fn merge(&mut self, patch: &ModelCapabilities) {
        for field in Self::FIELDS {
            if let Some(value) = patch.get(field) {
                self.set(field, Some(value));
            }
        }
    }
}

pub const NO_MODEL_CAPABILITIES: ModelCapabilities = ModelCapabilities {
    vision: Some(false),
    audio: Some(false),
    video: Some(false),
    documents: Some(false),
};

pub const UNKNOWN_MODEL_CAPABILITIES: ModelCapabilities = ModelCapabilities {
    vision: None,
    audio: None,
    video: None,
    documents: None,
};

/// Reads capabilities from provider metadata; no declared modalities means unknown.
pub fn model_capabilities(model: Option<&CatalogModel>) -> Option<ModelCapabilities> {
    let model = model?;
    let declared = [model.images, model.audio, model.video, model.documents]
        .iter()
        .any(Option::is_some);
    if !declared {
        return None;
    }
    Some(ModelCapabilities {
        vision: Some(model.images == Some(true)),
        audio: Some(model.audio == Some(true)),
        video: Some(model.video == Some(true)),
        documents: Some(model.documents == Some(true)),
    })
}

fn published_reasoning_levels(row: &serde_json::Map<String, Value>) -> Vec<String> {
    let regular = row
        .get("reasoning")
        .and_then(|value| value.get("supported_efforts"))
        .and_then(Value::as_array);
    let capabilities = row
        .get("capabilities")
        .and_then(|value| value.get("reasoning"))
        .and_then(|value| value.get("effort"))
        .and_then(Value::as_array);
    let levels = row
        .get("supported_reasoning_levels")
        .and_then(Value::as_array);
    let declared = regular.or(capabilities).or(levels);
    let Some(declared) = declared else {
        return Vec::new();
    };
    let names: Vec<String> = declared
        .iter()
        .filter_map(|level| {
            if let Some(text) = level.as_str() {
                Some(text.to_owned())
            } else {
                level
                    .get("effort")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            }
        })
        .collect();
    MODEL_REASONING_LEVELS
        .iter()
        .filter(|level| names.iter().any(|name| name == *level))
        .map(|level| (*level).to_owned())
        .collect()
}

/// Maps published rows to model entries; fields not published stay absent.
pub fn catalog_models_from_rows(base_url: &str, rows: &[Value]) -> Vec<CatalogModel> {
    let mut out = Vec::new();
    for row in super::opencode_zen::served_models(base_url, rows) {
        let Some(record) = row.as_object() else {
            continue;
        };
        let id = match record.get("id").or_else(|| record.get("slug")) {
            Some(Value::String(id)) if !id.trim().is_empty() => id.clone(),
            _ => continue,
        };
        let legacy = record
            .get("architecture")
            .and_then(|value| value.get("input_modalities"))
            .and_then(Value::as_array);
        let modern = record
            .get("modalities")
            .and_then(|value| value.get("input"))
            .and_then(Value::as_array);
        let declared: Vec<String> = legacy
            .into_iter()
            .flatten()
            .chain(modern.into_iter().flatten())
            .filter_map(Value::as_str)
            .map(|value| value.trim().to_lowercase())
            .collect();
        let accepts = |kind: &str| {
            declared
                .iter()
                .any(|value| value == kind || value.starts_with(&format!("{kind}/")))
        };
        let accepts_documents =
            accepts("file") || accepts("document") || accepts("application/pdf");
        let has_modalities = legacy.is_some() || modern.is_some();
        let params: &[Value] = record
            .get("supported_parameters")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let context = [
            record.get("context_length"),
            record.get("context_window"),
            record.get("limit").and_then(|value| value.get("context")),
        ]
        .into_iter()
        .flatten()
        .find_map(Value::as_u64);
        let levels = published_reasoning_levels(record);
        let reasoning = params
            .iter()
            .any(|value| value.as_str() == Some("reasoning"))
            || !levels.is_empty();
        let free = is_free_model(base_url, &row);
        out.push(CatalogModel {
            id,
            context,
            images: has_modalities.then_some(accepts("image")),
            audio: has_modalities.then_some(accepts("audio")),
            video: has_modalities.then_some(accepts("video")),
            documents: has_modalities.then_some(accepts_documents),
            reasoning: reasoning.then_some(true),
            reasoning_levels: (!levels.is_empty()).then_some(levels),
            free: free.then_some(true),
        });
    }
    out
}

pub async fn fetch_catalog_models(
    transport: &dyn ProbeTransport,
    name: &str,
    ctx: &ModelContext<'_>,
) -> Vec<String> {
    crate::connectors::fetch_catalog_models(transport, name, ctx).await
}

pub async fn fetch_decision_models(
    transport: &dyn ProbeTransport,
    name: &str,
    ctx: &ModelContext<'_>,
) -> Vec<String> {
    crate::connectors::fetch_decision_models(transport, name, ctx).await
}

/// The provider's full catalog; empty when it cannot be asked.
pub async fn fetch_catalog(
    transport: &dyn ProbeTransport,
    name: &str,
    ctx: &ModelContext<'_>,
) -> Vec<CatalogModel> {
    let Some(entry) = ctx.catalog.get(name) else {
        return Vec::new();
    };
    if let Some(models) = &entry.models
        && !models.is_empty()
    {
        return models
            .iter()
            .map(|id| CatalogModel {
                id: id.clone(),
                context: None,
                images: None,
                audio: None,
                video: None,
                documents: None,
                reasoning: None,
                reasoning_levels: None,
                free: None,
            })
            .collect();
    }
    if entry.base_url.trim().is_empty() {
        return Vec::new();
    }
    let Some((rows, base)) = published_model_rows(transport, name, ctx).await else {
        return Vec::new();
    };
    catalog_models_from_rows(&base, &rows)
}

pub async fn resolve_model_metadata(
    transport: &dyn ProbeTransport,
    opts: &ProviderOptions,
    catalog: &ProviderCatalog,
    env: &BTreeMap<String, String>,
) -> Option<CatalogModel> {
    if let Some(client) = official_client_for_options(opts, catalog) {
        let (_, id) = crate::llm::catalog::split_model_id(&opts.model);
        let models = official_client_catalog(&client).await?;
        return models.into_iter().find(|model| model.id == id);
    }
    let lookup = |name: &str| env.get(name).cloned();
    let context = ProviderContext::new(&lookup);
    let plan = resolve_provider_plan(opts, catalog, &context).ok()?;
    let mut probe_env = env.clone();
    if let Some(binding) = &plan.binding {
        let credential = resolve_credential(&binding.provider).ok()??;
        if credential.api_key.trim().is_empty() {
            return None;
        }
        if !may_sign(
            &credential,
            &format!("{}/models", plan.base_url),
            binding.endpoint_bound,
        ) {
            return None;
        }
        probe_env.extend(credential.env.clone());
    } else if !plan.api_key.is_empty() {
        let key_name = plan
            .api_key_env
            .clone()
            .unwrap_or_else(|| "API_KEY".to_owned());
        probe_env.insert(key_name, plan.api_key.clone());
    }
    let mut probe_catalog = BTreeMap::new();
    probe_catalog.insert(
        "__active_model__".to_owned(),
        CatalogEntry {
            api: "openai-completions".to_owned(),
            base_url: plan.base_url.clone(),
            api_key_env: if plan.binding.is_some()
                || !plan.api_key.is_empty()
                || plan.api_key_env.is_some()
            {
                plan.api_key_env
                    .clone()
                    .unwrap_or_else(|| "API_KEY".to_owned())
            } else {
                String::new()
            },
            headers: plan
                .binding
                .as_ref()
                .and_then(|binding| binding.headers_template.clone())
                .or_else(|| plan.headers.clone()),
            models: None,
            decision_models: None,
            models_query: catalog
                .get(&plan.provider)
                .and_then(|entry| entry.models_query.clone()),
        },
    );
    let ctx = ModelContext {
        catalog: &probe_catalog,
        env: &probe_env,
        redirect_error: plan.binding.is_some(),
    };
    let wanted = opts.model.trim();
    for attempt in 0..CAPABILITY_ATTEMPTS {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(CAPABILITY_RETRY_DELAY_MS)).await;
        }
        let models = fetch_catalog(transport, "__active_model__", &ctx).await;
        if models.is_empty() {
            continue;
        }
        if let Some(found) = models
            .into_iter()
            .find(|model| model.id == plan.model_id || model.id == wanted)
        {
            return Some(found);
        }
        return None;
    }
    None
}
