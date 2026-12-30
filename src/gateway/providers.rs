//! Provider helpers: catalog discovery, address probes and host-entered keyed providers.
use std::collections::BTreeMap;
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::Response;
use kou_protocol::{
    KeyedProvider, KeyedProviderRemoveRequest, ProviderApi, ProviderModelsRequest,
    ProviderProbeRequest,
};
use serde_json::json;

use super::connectors::probe_transport;
use super::http;
use super::models_catalog::{forget_keyed_label, set_keyed_label};
use super::router::{GatewayState, is_admin, is_authorized};
use crate::app::models::forget_custom_models;
use crate::config::model_profiles::{DEFAULT_REASONING, ModelTarget, model_ref_for};
use crate::connectors::types::CredentialTest;
use crate::connectors::{AddressProbe, ModelContext, fetch_catalog_models, test_address};
use crate::llm::builtin_catalog;
use crate::llm::credentials::has_credential_source;
use crate::llm::keyed_providers::{
    KeyedProviderInput, forget_keyed_provider, keyed_provider, set_keyed_provider,
};
use crate::llm::providers::{installation_catalog, resolve};

fn no_store(mut response: Response) -> Response {
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    response
}

pub async fn models(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let request: ProviderModelsRequest = match http::parse_body(&body, false) {
        Ok(request) => request,
        Err(response) => return response,
    };
    let raw_base = request.base_url.unwrap_or_default();
    let api_key = request.api_key.unwrap_or_default();
    let api = request
        .api
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| "openai-completions".to_owned());
    let Some(address) = crate::llm::keyed_providers::parse_provider_address(raw_base.trim(), false)
    else {
        return http::error(StatusCode::BAD_REQUEST, "the address is not valid");
    };
    let mut catalog = BTreeMap::new();
    catalog.insert(
        "custom".to_owned(),
        crate::llm::CatalogEntry {
            api: api.clone(),
            base_url: address,
            api_key_env: "KOU_CUSTOM_KEY".to_owned(),
            ..crate::llm::CatalogEntry::default()
        },
    );
    let mut env = BTreeMap::new();
    env.insert("KOU_CUSTOM_KEY".to_owned(), api_key);
    let ctx = ModelContext {
        catalog: &catalog,
        env: &env,
        redirect_error: false,
    };
    let transport = probe_transport();
    let models = fetch_catalog_models(transport.as_ref(), "custom", &ctx).await;
    no_store(http::json(StatusCode::OK, json!({ "models": models })))
}

async fn probe_saved_model(state: &GatewayState, provider: &str, model: &str) -> CredentialTest {
    let target = ModelTarget {
        provider: provider.to_owned(),
        model: model.to_owned(),
        reasoning: DEFAULT_REASONING.to_owned(),
        context_window: None,
    };
    let reference = model_ref_for(&target);
    let catalog = match state.cwd.as_deref() {
        Some(cwd) => installation_catalog(cwd),
        None => builtin_catalog(),
    };
    let resolved = match resolve(&reference, &catalog, |name| std::env::var(name).ok(), None) {
        Ok(resolved) => resolved,
        Err(error) => {
            return CredentialTest {
                ok: false,
                model: reference,
                ms: 0,
                error: Some(error.to_string()),
            };
        }
    };
    let transport = probe_transport();
    test_address(
        transport.as_ref(),
        AddressProbe {
            base_url: resolved.base_url,
            api_key: resolved.api_key,
            model: resolved.model_id,
            api: Some(resolved.dialect.as_str().to_owned()),
        },
    )
    .await
}

pub async fn probe(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let request: ProviderProbeRequest = match http::parse_body(&body, false) {
        Ok(request) => request,
        Err(response) => return response,
    };
    let api_key = request.api_key.unwrap_or_default();
    let api = request
        .api
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| "openai-completions".to_owned());
    let model = request.model.unwrap_or_default().trim().to_owned();
    let provider = request.provider.unwrap_or_default().trim().to_owned();
    if !provider.is_empty() && !model.is_empty() {
        let result = probe_saved_model(&state, &provider, &model).await;
        return no_store(http::json(StatusCode::OK, result));
    }
    let raw_base = request.base_url.unwrap_or_default();
    let Some(address) = crate::llm::keyed_providers::parse_provider_address(raw_base.trim(), false)
    else {
        return http::json(
            StatusCode::BAD_REQUEST,
            json!({ "ok": false, "model": model, "ms": 0, "error": "the address is not valid" }),
        );
    };
    if model.is_empty() {
        return http::json(
            StatusCode::BAD_REQUEST,
            json!({ "ok": false, "model": model, "ms": 0, "error": "missing model" }),
        );
    }
    let transport = probe_transport();
    let result = test_address(
        transport.as_ref(),
        AddressProbe {
            base_url: address,
            api_key,
            model,
            api: Some(api),
        },
    )
    .await;
    no_store(http::json(StatusCode::OK, result))
}

fn api_name(api: Option<ProviderApi>) -> String {
    match api.unwrap_or(ProviderApi::OpenAiCompletions) {
        ProviderApi::OpenAiCompletions => "openai-completions".to_owned(),
        ProviderApi::OpenAiResponses => "openai-responses".to_owned(),
    }
}

fn env_trimmed(name: &str) -> String {
    std::env::var(name).unwrap_or_default().trim().to_owned()
}

fn clear_environment_endpoint(provider: &str, old_key: Option<&str>) {
    let base = env_trimmed("BASE_URL");
    let key = env_trimmed("API_KEY");
    if !base.is_empty() || !key.is_empty() {
        let declared = env_trimmed("PROVIDER");
        let name = if !declared.is_empty() {
            declared
        } else if base.is_empty() {
            "openai".to_owned()
        } else {
            "openai-compatible".to_owned()
        };
        if name == provider {
            // Process environment is global; only the host's declared endpoint is cleared.
            unsafe {
                std::env::remove_var("PROVIDER");
                std::env::remove_var("BASE_URL");
                std::env::remove_var("API_KEY");
            }
        }
    }
    let copy = env_trimmed("OPENCODE_GO_API_KEY");
    if (provider == "oc-go" || provider == "opencode")
        && !copy.is_empty()
        && (old_key == Some(copy.as_str()) || copy == key)
    {
        unsafe {
            std::env::remove_var("OPENCODE_GO_API_KEY");
        }
    }
}

pub async fn keyed(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    method: axum::http::Method,
    body: Bytes,
) -> Response {
    if !is_admin(&state, &headers) {
        return http::error(
            StatusCode::FORBIDDEN,
            "only the server host can change providers with their own key",
        );
    }
    if method == axum::http::Method::PUT {
        let request: KeyedProvider = match http::parse_body(&body, false) {
            Ok(request) => request,
            Err(response) => return response,
        };
        if !request.is_valid() {
            return http::error(StatusCode::BAD_REQUEST, "invalid_request");
        }
        let provider = request.provider.trim().to_owned();
        if has_credential_source(&provider) {
            return http::error(
                StatusCode::BAD_REQUEST,
                "a linked account already uses this name",
            );
        }
        let label = request
            .label
            .as_deref()
            .map(str::trim)
            .filter(|label| !label.is_empty())
            .map(str::to_owned);
        let input = KeyedProviderInput {
            provider: provider.clone(),
            label: label.clone(),
            api: Some(api_name(request.api)),
            base_url: request.base_url,
            api_key: Some(request.api_key),
        };
        match set_keyed_provider(input) {
            Ok(_) => {
                set_keyed_label(&provider, label.as_deref());
                if let Some(data_dir) = state.data_dir.as_deref() {
                    let _ = crate::app::models::forget_provider_capabilities(data_dir, &provider);
                    super::models_live::forget_and_refresh(data_dir, &provider);
                }
                http::json(StatusCode::OK, json!({ "ok": true }))
            }
            Err(message) => http::error(StatusCode::BAD_REQUEST, message),
        }
    } else {
        let request: KeyedProviderRemoveRequest = match http::parse_body(&body, false) {
            Ok(request) => request,
            Err(response) => return response,
        };
        let provider = request.provider.trim();
        let old_key = keyed_provider(provider)
            .map(|keyed| keyed.api_key)
            .filter(|key| !key.is_empty());
        forget_keyed_provider(provider);
        forget_keyed_label(provider);
        clear_environment_endpoint(provider, old_key.as_deref());
        if !has_credential_source(provider)
            && let Some(data_dir) = state.data_dir.as_deref()
        {
            forget_custom_models(data_dir, provider);
        }
        if let Some(data_dir) = state.data_dir.as_deref() {
            let _ = crate::app::models::forget_provider_capabilities(data_dir, provider);
            super::models_live::forget_and_refresh(data_dir, provider);
        }
        http::json(StatusCode::OK, json!({ "ok": true }))
    }
}
