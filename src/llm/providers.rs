//! Which endpoint answers, with which credential, and what the request may sign.
use std::collections::BTreeMap;
use std::path::Path;

use serde::{Deserialize, Serialize};

use super::catalog::{CatalogEntry, normalize_base_url};
use super::credentials::resolve_credential;
use super::provider_kind::ProviderKind;
pub use super::provider_plan::{
    ProviderBinding, ProviderContext, ProviderOptions, ResolvedPlan, resolve_provider_plan,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Dialect {
    /// `/chat/completions`, the dialect every compatible provider speaks.
    ChatCompletions,
    /// `/responses`, the subscription dialect.
    Responses,
    /// An official client installed on this machine runs the conversation itself.
    OfficialClient,
}

impl Dialect {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "openai-completions" => Some(Dialect::ChatCompletions),
            "openai-responses" => Some(Dialect::Responses),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Dialect::ChatCompletions => "openai-completions",
            Dialect::Responses => "openai-responses",
            Dialect::OfficialClient => "official-client",
        }
    }

    /// The path appended to the base URL.
    pub fn path(self) -> &'static str {
        match self {
            Dialect::ChatCompletions => "chat/completions",
            Dialect::Responses => "responses",
            Dialect::OfficialClient => "",
        }
    }
}

/// A provider resolved for one run: a concrete endpoint and the credential that signs it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedProvider {
    pub name: String,
    pub model_id: String,
    pub base_url: String,
    pub api_key: String,
    pub dialect: Dialect,
    pub kind: ProviderKind,
    pub headers: BTreeMap<String, String>,
    /// The credential only signs the endpoint it was registered for.
    pub endpoint_bound: bool,
}

impl ResolvedProvider {
    pub fn url(&self) -> String {
        format!(
            "{}/{}",
            normalize_base_url(&self.base_url),
            self.dialect.path()
        )
    }

    /// A header can take its value from the environment; a header with no value is not sent.
    pub fn apply_env_headers(&mut self, env: impl Fn(&str) -> Option<String>) {
        let mut out = BTreeMap::new();
        for (name, value) in std::mem::take(&mut self.headers) {
            if let Some(variable) = value.strip_prefix('$') {
                if let Some(value) = env(variable).filter(|value| !value.is_empty()) {
                    out.insert(name, value);
                }
                continue;
            }
            out.insert(name, value);
        }
        self.headers = out;
    }
}

/// What a plan asks for, before the catalog and the credentials are consulted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderPlan {
    pub provider: String,
    pub model_id: String,
    pub base_url: String,
    pub api_key: String,
    pub api: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub headers: Option<BTreeMap<String, String>>,
}

#[derive(Debug, thiserror::Error)]
pub enum ProviderError {
    #[error("no model was chosen")]
    NoModel,
    #[error("no credential for provider '{0}'")]
    MissingCredential(String),
    #[error("credential for provider '{0}' is no longer available: {1}")]
    CredentialUnavailable(String, String),
    #[error("the endpoint of provider '{0}' is not a valid URL")]
    InvalidEndpoint(String),
    #[error("the provider answers in an unknown dialect: {0}")]
    UnknownDialect(String),
    #[error(
        "provider api '{api}' in entry '{provider}' is not supported yet (future extension: native non-OpenAI endpoints)"
    )]
    UnsupportedApi { api: String, provider: String },
    #[error("the synchronized credential for '{0}' only signs its original endpoint")]
    CredentialBound(String),
}

/// Resolves `provider/model` against the built-in catalog, the written one and the environment.
pub fn resolve(
    model: &str,
    catalog: &BTreeMap<String, CatalogEntry>,
    env: impl Fn(&str) -> Option<String> + Sync,
    api_key_override: Option<&str>,
) -> Result<ResolvedProvider, ProviderError> {
    let manual_key = api_key_override
        .map(str::trim)
        .is_some_and(|value| !value.is_empty());
    if !manual_key
        && let Some(client) = super::native::access::official_client_for_ref(model, catalog)
    {
        let (_, id) = super::catalog::split_model_id(model);
        if id.is_empty() {
            return Err(ProviderError::NoModel);
        }
        return Ok(ResolvedProvider {
            name: client.id().as_str().to_owned(),
            model_id: id,
            base_url: String::new(),
            api_key: String::new(),
            dialect: Dialect::OfficialClient,
            kind: ProviderKind::OfficialClient,
            headers: BTreeMap::new(),
            endpoint_bound: false,
        });
    }
    let opts = ProviderOptions {
        model: model.to_owned(),
        api_key: api_key_override.map(str::to_owned),
        ..ProviderOptions::default()
    };
    let ctx = ProviderContext::new(&env);
    let plan = resolve_provider_plan(&opts, catalog, &ctx)?;
    if plan.model_id.is_empty() {
        return Err(ProviderError::NoModel);
    }
    if plan.base_url.trim().is_empty() {
        return Err(ProviderError::InvalidEndpoint(plan.provider));
    }
    let mut endpoint_bound = plan
        .binding
        .as_ref()
        .is_some_and(|binding| binding.endpoint_bound);
    let mut api_key = plan.api_key.trim().to_owned();
    if let Some(binding) = &plan.binding {
        match resolve_credential(&binding.provider) {
            Ok(Some(credential)) => {
                endpoint_bound = endpoint_bound || credential.endpoint_bound;
                api_key = credential.api_key.trim().to_owned();
                if api_key.is_empty() {
                    return Err(ProviderError::CredentialUnavailable(
                        plan.provider,
                        "empty credential".to_owned(),
                    ));
                }
            }
            Ok(None) if api_key.is_empty() => {
                return Err(ProviderError::MissingCredential(plan.provider));
            }
            Ok(None) => {}
            Err(message) => {
                return Err(ProviderError::CredentialUnavailable(plan.provider, message));
            }
        }
    }
    if api_key.is_empty() {
        return Err(ProviderError::MissingCredential(plan.provider));
    }
    let dialect = match plan.kind {
        ProviderKind::OpenaiResponses => Dialect::Responses,
        ProviderKind::OfficialClient => Dialect::OfficialClient,
        _ => Dialect::ChatCompletions,
    };
    let mut resolved = ResolvedProvider {
        name: plan.provider,
        model_id: plan.model_id,
        base_url: plan.base_url,
        api_key,
        dialect,
        kind: plan.kind,
        headers: plan.headers.unwrap_or_default(),
        endpoint_bound,
    };
    if let Ok(Some(credential)) = resolve_credential(&resolved.name) {
        resolved.apply_credential_headers(&credential.env);
    }
    Ok(resolved)
}

impl ResolvedProvider {
    fn apply_credential_headers(&mut self, env: &BTreeMap<String, String>) {
        let mut out = BTreeMap::new();
        for (name, value) in std::mem::take(&mut self.headers) {
            if let Some(variable) = value.strip_prefix('$') {
                if let Some(value) = env.get(variable).filter(|value| !value.is_empty()) {
                    out.insert(name, value.clone());
                }
                continue;
            }
            out.insert(name, value);
        }
        self.headers = out;
        super::provider_fetch::apply_credential_env_headers(&mut self.headers, env);
    }
}

/// The catalog of an installation: the written entries over the built-in ones.
pub fn installation_catalog(cwd: &Path) -> BTreeMap<String, CatalogEntry> {
    super::catalog::load_providers_catalog(cwd)
}

/// Reads a JSON file of hand-entered providers (`KOU_PROVIDERS`), never a value.
pub fn catalog_from_json(raw: &str) -> BTreeMap<String, CatalogEntry> {
    serde_json::from_str::<BTreeMap<String, CatalogEntry>>(raw).unwrap_or_default()
}
