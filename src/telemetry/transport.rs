//! Telemetry delivery behind an injectable transport so tests never open a socket.
use std::future::Future;
use std::pin::Pin;

use serde_json::Value;

pub trait TelemetryTransport: Send + Sync {
    fn post<'a>(
        &'a self,
        url: &'a str,
        payload: &'a Value,
    ) -> Pin<Box<dyn Future<Output = Result<u16, String>> + Send + 'a>>;
}

#[derive(Debug, Clone)]
pub struct HttpTransport {
    client: reqwest::Client,
}

impl Default for HttpTransport {
    fn default() -> Self {
        Self::new()
    }
}

impl HttpTransport {
    pub fn new() -> Self {
        let client = reqwest::Client::builder()
            .user_agent(concat!("kou/", env!("CARGO_PKG_VERSION")))
            .build()
            .unwrap_or_default();
        HttpTransport { client }
    }
}

impl TelemetryTransport for HttpTransport {
    fn post<'a>(
        &'a self,
        url: &'a str,
        payload: &'a Value,
    ) -> Pin<Box<dyn Future<Output = Result<u16, String>> + Send + 'a>> {
        let payload = payload.clone();
        Box::pin(async move {
            let response = self
                .client
                .post(url)
                .json(&payload)
                .send()
                .await
                .map_err(|error| error.to_string())?;
            Ok(response.status().as_u16())
        })
    }
}
