// Small JSON-over-HTTP seam shared by the memory embedding and reranking clients.
use std::sync::OnceLock;
use std::time::Duration;

use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpResponse {
    pub status: u16,
    pub body: String,
}

pub trait HttpJsonTransport: Send + Sync {
    fn post_json(
        &self,
        url: &str,
        bearer: Option<&str>,
        body: &Value,
        timeout: Duration,
    ) -> Result<HttpResponse, String>;
}

#[derive(Debug, Default, Clone, Copy)]
pub struct ReqwestTransport;

fn runtime() -> &'static tokio::runtime::Runtime {
    static RUNTIME: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("http runtime")
    })
}

async fn send(
    url: String,
    bearer: Option<String>,
    body: Value,
    timeout: Duration,
) -> Result<HttpResponse, String> {
    let client = reqwest::Client::builder()
        .timeout(timeout)
        .build()
        .map_err(|error| error.to_string())?;
    let mut request = client.post(&url).json(&body);
    if let Some(key) = bearer.filter(|key| !key.is_empty()) {
        request = request.bearer_auth(key);
    }
    let response = request.send().await.map_err(|error| error.to_string())?;
    let status = response.status().as_u16();
    let body = response.text().await.map_err(|error| error.to_string())?;
    Ok(HttpResponse { status, body })
}

impl HttpJsonTransport for ReqwestTransport {
    fn post_json(
        &self,
        url: &str,
        bearer: Option<&str>,
        body: &Value,
        timeout: Duration,
    ) -> Result<HttpResponse, String> {
        let url = url.to_owned();
        let bearer = bearer.map(str::to_owned);
        let body = body.clone();
        // The trait is synchronous; run the request on the dedicated runtime from a worker
        // thread so it is safe from inside another async runtime too.
        std::thread::spawn(move || runtime().block_on(send(url, bearer, body, timeout)))
            .join()
            .map_err(|_| "http worker panicked".to_owned())?
    }
}
