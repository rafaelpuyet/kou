//! Model-backed classifiers shared by the composed runtime: the decision model for codemode
//! `classify` and the session model for vault field detection.
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use futures_util::future::BoxFuture;
use serde_json::{Value, json};

use crate::app::models::ProfileHealth;
use crate::config::ModelDecisionTarget;
use crate::config::model_profiles::ModelProfiles;
use crate::llm::catalog::{ProviderCatalog, may_sign, with_env_headers};
use crate::llm::credentials::resolve_credential;
use crate::llm::decision_model::{
    DECISION_TIMEOUT_MS, DecisionAnswer, DecisionModel, DecisionRequest, decision_endpoint_for,
};
use crate::llm::messages::{ChatMessage, ModelRequest};
use crate::llm::provider_plan::{ProviderContext, ProviderOptions, resolve_provider_plan};
use crate::llm::providers::resolve;
use crate::llm::stream::{Transport, stream_chat};
use crate::tools::classify::Classifier;
use crate::vault::classifier::{
    FIELD_VERDICT_INSTRUCTION, FieldClassifier, FillKind, build_field_verdict_prompt,
    parse_field_verdicts,
};
use crate::vault::detector::{FieldFacts, FieldType};

use super::EnvLookup;
use super::turn::select_model;
use crate::tools::with_usage_origin;
use crate::usage::UsageOrigin;

fn short_error(text: &str) -> String {
    let redacted = text
        .split_whitespace()
        .map(|token| {
            if token.starts_with("sk-") && token.len() > 8 {
                "[REDACTED]"
            } else {
                token
            }
        })
        .collect::<Vec<_>>()
        .join(" ");
    if redacted.chars().count() > 300 {
        let mut short: String = redacted.chars().take(297).collect();
        short.push_str("...");
        short
    } else {
        redacted
    }
}

fn provider_error(status: u16, body: Option<&Value>) -> String {
    if let Some(Value::Object(record)) = body {
        if let Some(error) = record.get("error") {
            if let Some(text) = error.as_str()
                && !text.trim().is_empty()
            {
                return short_error(text);
            }
            if let Value::Object(error) = error {
                for key in ["message", "type", "code"] {
                    if let Some(text) = error.get(key).and_then(Value::as_str)
                        && !text.trim().is_empty()
                    {
                        return short_error(text);
                    }
                }
            }
        }
        for key in ["message", "detail"] {
            if let Some(text) = record.get(key).and_then(Value::as_str)
                && !text.trim().is_empty()
            {
                return short_error(text);
            }
        }
    }
    format!("Decision model request failed (HTTP {status})")
}

async fn request_decision<T: Transport>(
    transport: &T,
    choice: &DecisionModel,
    request: &DecisionRequest,
    env: &EnvLookup,
    catalog: &ProviderCatalog,
) -> Result<DecisionAnswer, String> {
    let provider = choice.provider.trim();
    let model = choice.model.trim();
    if provider.is_empty() || model.is_empty() {
        return Err("No decision model is configured. Choose one in Settings → Models.".to_owned());
    }
    let plan = resolve_provider_plan(
        &ProviderOptions {
            model: format!("{provider}/{model}"),
            ..ProviderOptions::default()
        },
        catalog,
        &ProviderContext::new(env.as_ref()),
    )
    .map_err(|error| short_error(&error.to_string()))?;
    let base_url = plan.base_url.trim();
    if base_url.is_empty() {
        return Err(format!(
            "No endpoint configured for provider \"{provider}\""
        ));
    }
    let mut api_key = plan.api_key.trim().to_owned();
    let mut headers = plan.headers.clone().unwrap_or_default();
    if let Some(binding) = &plan.binding {
        let credential = resolve_credential(&binding.provider)
            .map_err(|error| short_error(&error))?
            .filter(|credential| !credential.api_key.trim().is_empty())
            .ok_or_else(|| {
                format!(
                    "credential for provider '{}' is no longer available",
                    binding.provider
                )
            })?;
        api_key = credential.api_key.trim().to_owned();
        if !may_sign(&credential, base_url, binding.endpoint_bound) {
            return Err(format!(
                "the credential for '{}' only signs its original endpoint",
                binding.provider
            ));
        }
        let merged = |name: &str| credential.env.get(name).cloned().or_else(|| env(name));
        if let Some(template) = with_env_headers(binding.headers_template.as_ref(), merged) {
            for (name, value) in template {
                headers.insert(name, value);
            }
        }
    }
    let mut request_headers = BTreeMap::new();
    request_headers.insert("content-type".to_owned(), "application/json".to_owned());
    for (name, value) in headers {
        request_headers.insert(name, value);
    }
    if !api_key.is_empty() {
        request_headers.insert("authorization".to_owned(), format!("Bearer {api_key}"));
    }
    let body = serde_json::to_vec(&json!({
        "model": model,
        "state": request.state,
        "questions": request.questions,
    }))
    .map_err(|error| short_error(&error.to_string()))?;
    let url = decision_endpoint_for(base_url);
    let timeout = Duration::from_millis(DECISION_TIMEOUT_MS);
    let response = tokio::time::timeout(timeout, transport.post(&url, request_headers, body))
        .await
        .map_err(|_| short_error("decision model request timed out"))?
        .map_err(|error| short_error(&error))?;
    let parsed: Option<Value> = if response.body.trim().is_empty() {
        None
    } else {
        match serde_json::from_str::<Value>(&response.body) {
            Ok(value) => Some(value),
            Err(_) => {
                if !(200..300).contains(&response.status) {
                    return Err(provider_error(response.status, None));
                }
                return Err("decision model returned an invalid response".to_owned());
            }
        }
    };
    if !(200..300).contains(&response.status) {
        return Err(provider_error(response.status, parsed.as_ref()));
    }
    let Some(Value::Object(body)) = parsed else {
        return Err("decision model returned an invalid response".to_owned());
    };
    let Some(Value::Object(answers)) = body.get("answers") else {
        return Err("decision model returned an invalid response".to_owned());
    };
    let returned_model = body
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .unwrap_or(model)
        .to_owned();
    Ok(DecisionAnswer {
        model: returned_model,
        answers: answers.clone(),
    })
}

fn current_config(cwd: Option<&PathBuf>) -> Option<crate::config::Config> {
    let cwd = cwd?;
    let path = cwd.join(crate::config::CONFIG_FILE);
    if !path.is_file() {
        return None;
    }
    let raw = crate::config::read_config_file(&path).ok()?;
    Some(crate::config::parse_tolerant(&raw))
}

pub struct DecisionClassifier<T: Transport> {
    pub transport: T,
    pub catalog: ProviderCatalog,
    pub env: EnvLookup,
    pub decision: DecisionModel,
    pub cwd: Option<PathBuf>,
}

impl<T: Transport> DecisionClassifier<T> {
    fn current_decision(&self) -> DecisionModel {
        current_config(self.cwd.as_ref())
            .map(|config| DecisionModel::from(&config.decision_model))
            .unwrap_or_else(|| self.decision.clone())
    }
}

impl<T: Transport + Send + Sync> Classifier for DecisionClassifier<T> {
    fn classify<'a>(
        &'a self,
        request: &'a DecisionRequest,
    ) -> BoxFuture<'a, Result<DecisionAnswer, String>> {
        Box::pin(async move {
            let decision = self.current_decision();
            request_decision(
                &self.transport,
                &decision,
                request,
                &self.env,
                &self.catalog,
            )
            .await
        })
    }
}

pub fn decision_classifier<T: Transport + Send + Sync + 'static>(
    transport: T,
    catalog: ProviderCatalog,
    env: EnvLookup,
    target: &ModelDecisionTarget,
    cwd: Option<PathBuf>,
) -> Arc<dyn Classifier> {
    Arc::new(DecisionClassifier {
        transport,
        catalog,
        env,
        decision: DecisionModel::from(target),
        cwd,
    })
}

pub struct VaultModelClassifier<T: Transport> {
    pub transport: T,
    pub catalog: ProviderCatalog,
    pub model_profiles: ModelProfiles,
    pub default_profile: String,
    pub env: EnvLookup,
    pub cwd: Option<PathBuf>,
    pub health: Arc<ProfileHealth>,
}

impl<T: Transport> VaultModelClassifier<T> {
    async fn ask(&self, candidates: Vec<String>, prompt: &str) -> Result<String, String> {
        let mut last_error = String::new();
        for model in candidates {
            let Ok(provider) = resolve(&model, &self.catalog, |name| (self.env)(name), None) else {
                continue;
            };
            let mut request = ModelRequest::new(
                provider.model_id.clone(),
                vec![
                    ChatMessage::system(FIELD_VERDICT_INSTRUCTION),
                    ChatMessage::user(prompt),
                ],
            );
            request.max_tokens = Some(800);
            let call = stream_chat(&self.transport, &provider, &request, |_| {});
            match with_usage_origin(UsageOrigin::System, call).await {
                Ok(outcome) => return Ok(outcome.text),
                Err(error) => last_error = error.message,
            }
        }
        Err(last_error)
    }

    fn current_profiles(&self) -> ModelProfiles {
        current_config(self.cwd.as_ref())
            .map(|config| config.model_profiles)
            .unwrap_or_else(|| self.model_profiles.clone())
    }
}

impl<T: Transport + Send + Sync> FieldClassifier for VaultModelClassifier<T> {
    fn classify<'a>(
        &'a self,
        facts: &'a [FieldFacts],
        kind: Option<FillKind>,
    ) -> BoxFuture<'a, Result<Option<Vec<Option<FieldType>>>, String>> {
        Box::pin(async move {
            let profiles = self.current_profiles();
            let chosen = select_model(&profiles, &self.default_profile, None);
            if chosen.model_error.is_some() || chosen.model.is_empty() {
                return Ok(None);
            }
            let prompt = build_field_verdict_prompt(facts, kind);
            let mut candidates = vec![chosen.model.clone()];
            if !chosen.fallback.is_empty() && chosen.fallback != chosen.model {
                candidates.push(chosen.fallback.clone());
            }
            let chat = crate::tools::current_run_scope()
                .and_then(|scope| scope.chat_session_id)
                .unwrap_or_default();
            let asked = self.ask(candidates, &prompt);
            match self.health.run(&chosen.profile, asked, &chat).await {
                Ok(text) => Ok(parse_field_verdicts(&text, facts.len())),
                Err(error) => {
                    crate::log_warn!("[vault] field classifier unavailable: {error}");
                    Ok(None)
                }
            }
        })
    }
}

pub fn vault_model_classifier<T: Transport + Send + Sync + 'static>(
    transport: T,
    catalog: ProviderCatalog,
    model_profiles: ModelProfiles,
    default_profile: String,
    env: EnvLookup,
    cwd: Option<PathBuf>,
    health: Arc<ProfileHealth>,
) -> Arc<dyn FieldClassifier> {
    Arc::new(VaultModelClassifier {
        transport,
        catalog,
        model_profiles,
        default_profile,
        env,
        cwd,
        health,
    })
}
