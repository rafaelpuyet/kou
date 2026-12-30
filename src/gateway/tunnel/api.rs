//! HTTP client for the tunnel API: creation, certificate issuance and renewal checks.
use std::path::Path;
use std::time::Duration;

use chrono::{DateTime, Utc};
use reqwest::Method;
use serde_json::{Value, json};
use url::Url;

use super::protocol::USER_AGENT;
use super::storage::{self, Identity, PROFILE, Pending};

const RETRIES: u32 = 6;
const RETRY_BASE_MS: u64 = 250;
const RETRY_MAX_MS: u64 = 8000;

pub(crate) struct Api {
    base: String,
    client: reqwest::Client,
}

#[derive(Debug)]
pub(crate) struct ApiError {
    pub message: String,
    pub transient: bool,
}

impl ApiError {
    fn new(message: impl Into<String>, transient: bool) -> Self {
        ApiError {
            message: message.into(),
            transient,
        }
    }
}

pub(crate) enum CertState {
    Ready {
        certificate: String,
        chain: String,
        expiry: String,
    },
    Failed {
        reason: String,
    },
    Pending,
}

struct ApiResponse {
    status: u16,
    body: String,
    transient: bool,
}

fn retry_delay(attempt: u32, retry_after: Option<&str>) -> Duration {
    if let Some(seconds) = retry_after.and_then(|value| value.trim().parse::<u64>().ok()) {
        let delay = seconds.saturating_mul(1000).min(RETRY_MAX_MS);
        return Duration::from_millis(delay);
    }
    let base = RETRY_BASE_MS
        .saturating_mul(1u64 << attempt.min(16))
        .min(RETRY_MAX_MS);
    let half = base / 2;
    let jitter = (rand::random::<f64>() * half as f64) as u64;
    Duration::from_millis(half + jitter)
}

fn status_error(action: &str, response: &ApiResponse) -> ApiError {
    let trimmed = response.body.trim();
    let detail = if trimmed.is_empty() {
        format!("HTTP {}", response.status)
    } else {
        format!(
            "HTTP {}: {}",
            response.status,
            trimmed.chars().take(200).collect::<String>()
        )
    };
    ApiError::new(format!("{action}: {detail}"), response.transient)
}

impl Api {
    pub fn new(api_base: &str, proxy: Option<&Url>) -> Result<Self, String> {
        let base = api_base.trim().trim_end_matches('/').to_owned();
        if base.is_empty() {
            return Err("The tunnel API base URL is empty".into());
        }
        let mut builder = reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30));
        if let Some(proxy) = proxy {
            let configured = reqwest::Proxy::all(proxy.as_str())
                .map_err(|error| format!("The proxy option is not a valid proxy URL: {error}"))?;
            builder = builder.proxy(configured);
        }
        let client = builder
            .build()
            .map_err(|error| format!("Failed to build the tunnel HTTP client: {error}"))?;
        Ok(Api { base, client })
    }

    async fn request(
        &self,
        method: Method,
        path: &str,
        token: Option<&str>,
        body: Option<Value>,
        repeat: bool,
    ) -> Result<ApiResponse, ApiError> {
        let url = format!("{}{path}", self.base);
        let mut attempt = 0u32;
        loop {
            let mut request = self
                .client
                .request(method.clone(), &url)
                .header("user-agent", USER_AGENT);
            if let Some(token) = token {
                request = request.bearer_auth(token);
            }
            if let Some(body) = &body {
                request = request.json(body);
            }
            match request.send().await {
                Ok(response) => {
                    let status = response.status().as_u16();
                    let retry_after = response
                        .headers()
                        .get("retry-after")
                        .and_then(|value| value.to_str().ok())
                        .map(str::to_owned);
                    let body = response.text().await.unwrap_or_default();
                    let retryable = if repeat {
                        status == 429 || (500..=599).contains(&status)
                    } else {
                        matches!(status, 429 | 503 | 521 | 522 | 523 | 525)
                    };
                    if retryable && attempt < RETRIES {
                        tokio::time::sleep(retry_delay(attempt, retry_after.as_deref())).await;
                        attempt += 1;
                        continue;
                    }
                    return Ok(ApiResponse {
                        status,
                        body,
                        transient: retryable,
                    });
                }
                Err(error) => {
                    let retryable = repeat || error.is_connect();
                    if retryable && attempt < RETRIES {
                        tokio::time::sleep(retry_delay(attempt, None)).await;
                        attempt += 1;
                        continue;
                    }
                    return Err(ApiError::new(format!("transport error: {error}"), true));
                }
            }
        }
    }

    async fn create_tunnel(&self) -> Result<(String, String, String), ApiError> {
        let response = self
            .request(Method::POST, "/api/tunnel", None, Some(json!({})), false)
            .await?;
        if !(200..300).contains(&response.status) {
            return Err(status_error("Failed to create tunnel", &response));
        }
        let value: Value = serde_json::from_str(&response.body).map_err(|error| {
            ApiError::new(
                format!("Failed to create tunnel: invalid response: {error}"),
                false,
            )
        })?;
        let field = |pointer: &str| {
            value
                .pointer(pointer)
                .and_then(Value::as_str)
                .map(str::to_owned)
        };
        let (Some(id), Some(hostname), Some(token)) = (
            field("/tunnel/id"),
            field("/tunnel/hostname"),
            field("/token"),
        ) else {
            return Err(ApiError::new(
                "Failed to create tunnel: incomplete response",
                false,
            ));
        };
        Ok((id, hostname, token))
    }

    async fn bind_certificate(&self, id: &str, token: &str, csr: &str) -> Result<(), ApiError> {
        let path = format!("/api/tunnel/{id}/certificate");
        let response = self
            .request(
                Method::POST,
                &path,
                Some(token),
                Some(json!({ "csr": csr })),
                true,
            )
            .await?;
        if (200..300).contains(&response.status) || response.status == 409 {
            return Ok(());
        }
        Err(status_error(
            "Failed to start certificate issuance",
            &response,
        ))
    }

    async fn get_certificate(&self, id: &str, token: &str) -> Result<CertState, ApiError> {
        let path = format!("/api/tunnel/{id}/certificate");
        let response = self
            .request(Method::GET, &path, Some(token), None, true)
            .await?;
        if response.status != 200 {
            return Err(status_error("Failed to read certificate", &response));
        }
        let value: Value = serde_json::from_str(&response.body).map_err(|error| {
            ApiError::new(
                format!("Failed to read certificate: invalid response: {error}"),
                false,
            )
        })?;
        let state = value
            .get("state")
            .ok_or_else(|| ApiError::new("Failed to read certificate: missing state", false))?;
        match state.get("type").and_then(Value::as_str).unwrap_or("") {
            "ready" => {
                let certificate = state
                    .get("certificate")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned();
                let chain = state
                    .get("chain")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned();
                let expiry = state
                    .get("expiry")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        ApiError::new("Failed to read certificate: missing expiry", false)
                    })?
                    .to_owned();
                if certificate.trim().is_empty() {
                    return Err(ApiError::new(
                        "Failed to read certificate: empty certificate",
                        false,
                    ));
                }
                Ok(CertState::Ready {
                    certificate,
                    chain,
                    expiry,
                })
            }
            "failed" => {
                let reason = state
                    .get("reason")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown")
                    .to_owned();
                Ok(CertState::Failed { reason })
            }
            _ => Ok(CertState::Pending),
        }
    }
}

fn parse_expiry(expiry: &str) -> Result<DateTime<Utc>, String> {
    DateTime::parse_from_rfc3339(expiry)
        .map(|parsed| parsed.with_timezone(&Utc))
        .map_err(|error| format!("Invalid certificate expiry '{expiry}': {error}"))
}

async fn complete_pending(api: &Api, dir: &Path, pending: Pending) -> Result<Identity, String> {
    api.bind_certificate(&pending.id, &pending.token, &pending.csr)
        .await
        .map_err(|error| error.message)?;
    loop {
        match api
            .get_certificate(&pending.id, &pending.token)
            .await
            .map_err(|error| error.message)?
        {
            CertState::Ready {
                certificate,
                chain,
                expiry,
            } => {
                let certificate_expiry = parse_expiry(&expiry)?;
                let identity = Identity {
                    id: pending.id.clone(),
                    hostname: pending.hostname.clone(),
                    token: pending.token.clone(),
                    private_key: pending.private_key.clone(),
                    certificate,
                    chain,
                    certificate_expiry,
                };
                storage::save_identity(dir, &identity)?;
                return Ok(identity);
            }
            CertState::Failed { reason } => {
                return Err(format!("Certificate issuance failed: {reason}"));
            }
            CertState::Pending => tokio::time::sleep(Duration::from_secs(2)).await,
        }
    }
}

async fn provision(
    api: &Api,
    dir: &Path,
    id: String,
    hostname: String,
    token: String,
) -> Result<Identity, String> {
    let (private_key, csr) = storage::generate_key_and_csr(&hostname)?;
    let pending = Pending {
        id,
        hostname,
        token,
        private_key,
        csr,
    };
    storage::save_pending(dir, &pending)?;
    complete_pending(api, dir, pending).await
}

async fn refresh_identity(api: &Api, dir: &Path, existing: Identity) -> Result<Identity, String> {
    match api.get_certificate(&existing.id, &existing.token).await {
        Ok(CertState::Ready {
            certificate,
            chain,
            expiry,
        }) if certificate != existing.certificate => {
            let certificate_expiry = parse_expiry(&expiry)?;
            let renewed = Identity {
                certificate,
                chain,
                certificate_expiry,
                ..existing
            };
            storage::save_identity(dir, &renewed)?;
            Ok(renewed)
        }
        Ok(CertState::Failed { .. }) => {
            provision(api, dir, existing.id, existing.hostname, existing.token).await
        }
        Ok(_) => Ok(existing),
        Err(error) if error.transient && existing.certificate_expiry > Utc::now() => Ok(existing),
        Err(error) => Err(error.message),
    }
}

/// Loads the stored identity, renewing or provisioning it when needed.
pub(crate) async fn ensure_identity(
    api_base: &str,
    data_dir: &Path,
    proxy: Option<&Url>,
) -> Result<Identity, String> {
    let api = Api::new(api_base, proxy)?;
    let dir = storage::profile_dir(data_dir, PROFILE);
    if let Some(existing) = storage::load_identity(&dir)? {
        return refresh_identity(&api, &dir, existing).await;
    }
    if let Some(pending) = storage::load_pending(&dir)? {
        return complete_pending(&api, &dir, pending).await;
    }
    let (id, hostname, token) = api.create_tunnel().await.map_err(|error| error.message)?;
    provision(&api, &dir, id, hostname, token).await
}
