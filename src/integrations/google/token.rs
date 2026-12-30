use serde_json::{Map, Value};
use url::form_urlencoded::Serializer;

use super::super::http::{HttpRequest, json_object_or_empty};
use super::super::token_store::{GoogleTokenRecord, save_token, string_field};
use super::{GOOGLE_SCOPES, GoogleIntegrationError, GoogleService, PendingAuth};

fn token_error_message(record: &Map<String, Value>, fallback: &str) -> String {
    match string_field(record, "error").as_str() {
        "invalid_grant" => {
            "Google authorization expired or was revoked. Connect the account again from Integrations."
                .to_owned()
        }
        "access_denied" => "Google authorization was cancelled or denied.".to_owned(),
        "invalid_client" => {
            "Google rejected the server's client credentials. Check GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET."
                .to_owned()
        }
        _ => fallback.to_owned(),
    }
}

impl GoogleService {
    pub(super) async fn token_request(
        &self,
        body: String,
        fallback_message: &str,
    ) -> Result<GoogleTokenRecord, GoogleIntegrationError> {
        let request = HttpRequest {
            method: "POST".to_owned(),
            url: self.token_url.clone(),
            headers: vec![
                (
                    "content-type".to_owned(),
                    "application/x-www-form-urlencoded".to_owned(),
                ),
                ("accept".to_owned(), "application/json".to_owned()),
            ],
            body: Some(body),
        };
        let response = self.http.send(request).await.map_err(|_| {
            GoogleIntegrationError::new("Google authorization could not reach Google. Try again.")
        })?;
        let record = json_object_or_empty(&response.body);
        if !(200..300).contains(&response.status) {
            return Err(GoogleIntegrationError::new(token_error_message(
                &record,
                fallback_message,
            )));
        }
        let access_token = string_field(&record, "access_token");
        if access_token.is_empty() {
            return Err(GoogleIntegrationError::new(
                "Google did not return an access token.",
            ));
        }
        let refresh_token = {
            let value = string_field(&record, "refresh_token");
            (!value.is_empty()).then_some(value)
        };
        let expires_in = record
            .get("expires_in")
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite())
            .unwrap_or(3600.0);
        let scope = string_field(&record, "scope");
        let scopes = if scope.is_empty() {
            Vec::new()
        } else {
            scope.split_whitespace().map(str::to_owned).collect()
        };
        Ok(GoogleTokenRecord {
            access_token,
            refresh_token,
            expires_at: self.now() + (expires_in.max(0.0) * 1000.0) as i64,
            email: None,
            scopes,
        })
    }

    pub(super) async fn exchange_code(
        &self,
        code: &str,
        pending: &PendingAuth,
    ) -> Result<GoogleTokenRecord, GoogleIntegrationError> {
        let body = {
            let mut serializer = Serializer::new(String::new());
            serializer
                .append_pair("code", code)
                .append_pair("client_id", &self.client_id)
                .append_pair("redirect_uri", &pending.redirect_uri)
                .append_pair("grant_type", "authorization_code")
                .append_pair("code_verifier", &pending.code_verifier);
            if !self.client_secret.is_empty() {
                serializer.append_pair("client_secret", &self.client_secret);
            }
            serializer.finish()
        };
        let mut token = self
            .token_request(body, "Google authorization failed. Try again.")
            .await?;
        if token.scopes.is_empty() {
            token.scopes = GOOGLE_SCOPES
                .iter()
                .map(|scope| (*scope).to_owned())
                .collect();
        }
        Ok(token)
    }

    pub(super) async fn refresh_access_token(
        &self,
        token: &GoogleTokenRecord,
    ) -> Result<String, GoogleIntegrationError> {
        let body = {
            let mut serializer = Serializer::new(String::new());
            serializer
                .append_pair("client_id", &self.client_id)
                .append_pair(
                    "refresh_token",
                    token.refresh_token.as_deref().unwrap_or(""),
                )
                .append_pair("grant_type", "refresh_token");
            if !self.client_secret.is_empty() {
                serializer.append_pair("client_secret", &self.client_secret);
            }
            serializer.finish()
        };
        let refreshed = self
            .token_request(
                body,
                "Google authorization expired or was revoked. Connect the account again from Integrations.",
            )
            .await?;
        let updated = GoogleTokenRecord {
            access_token: refreshed.access_token,
            refresh_token: refreshed
                .refresh_token
                .or_else(|| token.refresh_token.clone()),
            expires_at: refreshed.expires_at,
            email: token.email.clone(),
            scopes: if refreshed.scopes.is_empty() {
                token.scopes.clone()
            } else {
                refreshed.scopes
            },
        };
        if save_token(&self.data_dir, &updated).is_err() {
            return Err(GoogleIntegrationError::new(
                "Google authorization could not be saved. Try again.",
            ));
        }
        Ok(updated.access_token)
    }

    pub(super) async fn fetch_email(&self, access_token: &str) -> String {
        let request = HttpRequest {
            method: "GET".to_owned(),
            url: format!("{}/users/me/profile", self.gmail_base_url),
            headers: vec![
                ("authorization".to_owned(), format!("Bearer {access_token}")),
                ("accept".to_owned(), "application/json".to_owned()),
            ],
            body: None,
        };
        let response = match self.http.send(request).await {
            Ok(response) => response,
            Err(_) => return String::new(),
        };
        if !(200..300).contains(&response.status) {
            return String::new();
        }
        json_object_or_empty(&response.body)
            .get("emailAddress")
            .and_then(Value::as_str)
            .map(|email| email.trim().to_owned())
            .unwrap_or_default()
    }
}
