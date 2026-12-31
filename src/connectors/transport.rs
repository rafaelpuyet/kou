//! Injectable HTTP transport for connector probes. Request and response shapes come from the
//! shared integration HTTP layer; the real implementation uses `reqwest` so it can refuse
//! redirects and bound the wait without touching a socket in tests.

use futures_util::future::BoxFuture;

use crate::integrations::http::{HttpRequest, HttpResponse};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProbeRequestOptions {
    pub follow_redirects: bool,
    pub timeout_ms: u64,
}

pub trait ProbeTransport: Send + Sync {
    fn send<'a>(
        &'a self,
        request: HttpRequest,
        options: ProbeRequestOptions,
    ) -> BoxFuture<'a, Result<HttpResponse, String>>;
}

#[derive(Debug, Clone, Default)]
pub struct ReqwestProbeTransport;

impl ProbeTransport for ReqwestProbeTransport {
    fn send<'a>(
        &'a self,
        request: HttpRequest,
        options: ProbeRequestOptions,
    ) -> BoxFuture<'a, Result<HttpResponse, String>> {
        Box::pin(async move {
            let policy = if options.follow_redirects {
                reqwest::redirect::Policy::limited(10)
            } else {
                reqwest::redirect::Policy::none()
            };
            let client = reqwest::Client::builder()
                .redirect(policy)
                .timeout(std::time::Duration::from_millis(options.timeout_ms))
                .build()
                .map_err(|error| error.without_url().to_string())?;
            let method = reqwest::Method::from_bytes(request.method.as_bytes())
                .map_err(|error| error.to_string())?;
            let mut builder = client.request(method, &request.url);
            for (name, value) in &request.headers {
                builder = builder.header(name, value);
            }
            if let Some(body) = request.body {
                builder = builder.body(body);
            }
            let response = builder
                .send()
                .await
                .map_err(|error| error.without_url().to_string())?;
            let status = response.status().as_u16();
            let body = response
                .text()
                .await
                .map_err(|error| error.without_url().to_string())?;
            Ok(HttpResponse { status, body })
        })
    }
}
