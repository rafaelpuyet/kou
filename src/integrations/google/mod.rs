//! The read-only Google connection: OAuth authorization, callback handling, token access and
//! disconnect. The token endpoint exchange lives in the `token` child module.
mod token;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};

use base64::Engine;
use chrono::Utc;
use rand::Rng;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use url::Url;

use super::google_html::{error_html, success_html};
use super::http::{HttpClient, HttpRequest, HttpResponse, ReqwestHttp};
use super::token_store::{load_token, remove_token_file, save_token};

pub const GOOGLE_SCOPES: [&str; 4] = [
    "openid",
    "email",
    "https://www.googleapis.com/auth/gmail.readonly",
    "https://www.googleapis.com/auth/calendar.events.readonly",
];

const DEFAULT_AUTH_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const DEFAULT_TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const DEFAULT_GMAIL_BASE_URL: &str = "https://gmail.googleapis.com/gmail/v1";
const DEFAULT_CALENDAR_BASE_URL: &str = "https://www.googleapis.com/calendar/v3";
pub const DEFAULT_REDIRECT_URI: &str = "http://127.0.0.1:8788/integrations/google/callback";
const STATE_TTL_MS: i64 = 10 * 60_000;
const REFRESH_MARGIN_MS: i64 = 60_000;

pub type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GoogleIntegrationStatus {
    pub available: bool,
    pub connected: bool,
    pub email: String,
    pub scopes: Vec<String>,
    pub redirect_uri: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GoogleCallbackResult {
    pub ok: bool,
    pub status: u16,
    pub html: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthStart {
    pub url: String,
    pub state: String,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct GoogleIntegrationError(pub String);

impl GoogleIntegrationError {
    pub fn new(message: impl Into<String>) -> Self {
        GoogleIntegrationError(message.into())
    }
}

/// Service options. Defaults match the deployed endpoints, transport and wall clock.
pub struct GoogleOptions {
    pub data_dir: PathBuf,
    pub client_id: Option<String>,
    pub client_secret: Option<String>,
    pub redirect_uri: Option<String>,
    pub http: Option<Arc<dyn HttpClient>>,
    pub now: Option<Clock>,
    pub auth_url: Option<String>,
    pub token_url: Option<String>,
    pub gmail_base_url: Option<String>,
    pub calendar_base_url: Option<String>,
}

impl GoogleOptions {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        GoogleOptions {
            data_dir: data_dir.into(),
            client_id: None,
            client_secret: None,
            redirect_uri: None,
            http: None,
            now: None,
            auth_url: None,
            token_url: None,
            gmail_base_url: None,
            calendar_base_url: None,
        }
    }
}

pub(super) struct PendingAuth {
    pub(super) code_verifier: String,
    pub(super) redirect_uri: String,
    pub(super) expires_at: i64,
}

pub struct GoogleService {
    pub(super) data_dir: PathBuf,
    pub(super) client_id: String,
    pub(super) client_secret: String,
    pub(super) redirect_uri: String,
    http: Arc<dyn HttpClient>,
    clock: Clock,
    auth_url: String,
    pub(super) token_url: String,
    gmail_base_url: String,
    calendar_base_url: String,
    pending: Mutex<HashMap<String, PendingAuth>>,
}

fn trimmed(value: Option<String>) -> String {
    value.unwrap_or_default().trim().to_owned()
}

fn trailing_slashes_removed(value: String) -> String {
    value.trim_end_matches('/').to_owned()
}

fn random_base64url(length: usize) -> String {
    let mut bytes = vec![0u8; length];
    rand::rng().fill(bytes.as_mut_slice());
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn query_value(query: &[(String, String)], key: &str) -> String {
    query
        .iter()
        .find(|(name, _)| name == key)
        .map(|(_, value)| value.trim().to_owned())
        .unwrap_or_default()
}

impl GoogleService {
    pub fn new(options: GoogleOptions) -> Self {
        let client_id = trimmed(options.client_id);
        let client_secret = trimmed(options.client_secret);
        let redirect = trimmed(options.redirect_uri);
        let redirect_uri = if redirect.is_empty() {
            DEFAULT_REDIRECT_URI.to_owned()
        } else {
            redirect
        };
        GoogleService {
            data_dir: options.data_dir,
            client_id,
            client_secret,
            redirect_uri,
            http: options.http.unwrap_or_else(|| Arc::new(ReqwestHttp::new())),
            clock: options
                .now
                .unwrap_or_else(|| Arc::new(|| Utc::now().timestamp_millis())),
            auth_url: options
                .auth_url
                .unwrap_or_else(|| DEFAULT_AUTH_URL.to_owned()),
            token_url: options
                .token_url
                .unwrap_or_else(|| DEFAULT_TOKEN_URL.to_owned()),
            gmail_base_url: trailing_slashes_removed(
                options
                    .gmail_base_url
                    .unwrap_or_else(|| DEFAULT_GMAIL_BASE_URL.to_owned()),
            ),
            calendar_base_url: trailing_slashes_removed(
                options
                    .calendar_base_url
                    .unwrap_or_else(|| DEFAULT_CALENDAR_BASE_URL.to_owned()),
            ),
            pending: Mutex::new(HashMap::new()),
        }
    }

    /// Builds the service from `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and
    /// `GOOGLE_REDIRECT_URI`.
    pub fn from_env(data_dir: impl Into<PathBuf>) -> Self {
        let mut options = GoogleOptions::new(data_dir);
        options.client_id = std::env::var("GOOGLE_CLIENT_ID").ok();
        options.client_secret = std::env::var("GOOGLE_CLIENT_SECRET").ok();
        options.redirect_uri = std::env::var("GOOGLE_REDIRECT_URI").ok();
        GoogleService::new(options)
    }

    pub fn available(&self) -> bool {
        !self.client_id.is_empty()
    }

    pub fn redirect_uri(&self) -> &str {
        &self.redirect_uri
    }

    pub fn gmail_base_url(&self) -> &str {
        &self.gmail_base_url
    }

    pub fn calendar_base_url(&self) -> &str {
        &self.calendar_base_url
    }

    pub fn now(&self) -> i64 {
        (self.clock)()
    }

    pub(super) fn lock_pending(&self) -> MutexGuard<'_, HashMap<String, PendingAuth>> {
        self.pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn status(&self) -> GoogleIntegrationStatus {
        let token = load_token(&self.data_dir);
        GoogleIntegrationStatus {
            available: self.available(),
            connected: token.is_some(),
            email: token
                .as_ref()
                .and_then(|item| item.email.clone())
                .unwrap_or_default(),
            scopes: token.map(|item| item.scopes).unwrap_or_default(),
            redirect_uri: self.redirect_uri.clone(),
        }
    }

    pub fn start_auth(&self) -> Result<AuthStart, GoogleIntegrationError> {
        if !self.available() {
            return Err(GoogleIntegrationError::new(
                "Google integration is not configured. Set GOOGLE_CLIENT_ID on the server.",
            ));
        }
        let now = self.now();
        let state = random_base64url(24);
        let code_verifier = random_base64url(32);
        let code_challenge = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(Sha256::digest(code_verifier.as_bytes()));
        {
            let mut pending = self.lock_pending();
            pending.retain(|_, item| item.expires_at > now);
            pending.insert(
                state.clone(),
                PendingAuth {
                    code_verifier,
                    redirect_uri: self.redirect_uri.clone(),
                    expires_at: now + STATE_TTL_MS,
                },
            );
        }
        let mut url = Url::parse(&self.auth_url).map_err(|_| {
            GoogleIntegrationError::new("Google integration is not configured correctly.")
        })?;
        {
            let mut params = url.query_pairs_mut();
            params.append_pair("client_id", &self.client_id);
            params.append_pair("redirect_uri", &self.redirect_uri);
            params.append_pair("response_type", "code");
            params.append_pair("scope", &GOOGLE_SCOPES.join(" "));
            params.append_pair("access_type", "offline");
            params.append_pair("prompt", "consent");
            params.append_pair("state", &state);
            params.append_pair("code_challenge", &code_challenge);
            params.append_pair("code_challenge_method", "S256");
        }
        Ok(AuthStart {
            url: url.to_string(),
            state,
        })
    }

    pub async fn handle_callback(&self, query: &[(String, String)]) -> GoogleCallbackResult {
        let state = query_value(query, "state");
        let pending = if state.is_empty() {
            None
        } else {
            let mut pending = self.lock_pending();
            pending.remove(&state)
        };
        let Some(pending) = pending else {
            return self
                .callback_error("The authorization request is invalid or has already been used.");
        };
        if pending.expires_at <= self.now() {
            return self.callback_error(
                "The authorization request has expired. Start again from Integrations.",
            );
        }
        let provider_error = query_value(query, "error");
        if !provider_error.is_empty() {
            return self.callback_error(if provider_error == "access_denied" {
                "Google authorization was cancelled or denied."
            } else {
                "Google authorization was not completed."
            });
        }
        let code = query_value(query, "code");
        if code.is_empty() {
            return self.callback_error("The authorization response did not include a code.");
        }
        let mut token = match self.exchange_code(&code, &pending).await {
            Ok(token) => token,
            Err(error) => return self.callback_error(&error.0),
        };
        let email = self.fetch_email(&token.access_token).await;
        if !email.is_empty() {
            token.email = Some(email.clone());
        }
        if save_token(&self.data_dir, &token).is_err() {
            return self.callback_error("Google authorization could not be completed. Try again.");
        }
        GoogleCallbackResult {
            ok: true,
            status: 200,
            html: success_html(&email),
        }
    }

    pub fn disconnect(&self) -> Result<GoogleIntegrationStatus, GoogleIntegrationError> {
        self.lock_pending().clear();
        remove_token_file(&self.data_dir).map_err(|_| {
            GoogleIntegrationError::new("Could not disconnect the Google account. Try again.")
        })?;
        Ok(self.status())
    }

    pub async fn access_token(&self) -> Result<String, GoogleIntegrationError> {
        let token = load_token(&self.data_dir).ok_or_else(|| {
            GoogleIntegrationError::new(
                "Google account is not connected. Connect it from Integrations.",
            )
        })?;
        if token.expires_at - self.now() > REFRESH_MARGIN_MS {
            return Ok(token.access_token);
        }
        match token.refresh_token.as_deref() {
            Some(refresh_token) if !refresh_token.is_empty() => {
                self.refresh_access_token(&token).await
            }
            _ => Err(GoogleIntegrationError::new(
                "Google authorization expired. Connect the account again from Integrations.",
            )),
        }
    }

    pub async fn api_fetch(&self, url: &str) -> Result<HttpResponse, GoogleIntegrationError> {
        let token = self.access_token().await?;
        let request = HttpRequest {
            method: "GET".to_owned(),
            url: url.to_owned(),
            headers: vec![
                ("authorization".to_owned(), format!("Bearer {token}")),
                ("accept".to_owned(), "application/json".to_owned()),
            ],
            body: None,
        };
        self.http
            .send(request)
            .await
            .map_err(|_| GoogleIntegrationError::new("Could not reach Google. Try again later."))
    }

    fn callback_error(&self, message: &str) -> GoogleCallbackResult {
        GoogleCallbackResult {
            ok: false,
            status: 400,
            html: error_html(message),
        }
    }
}
