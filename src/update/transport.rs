use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpResponse {
    pub status: u16,
    pub content_length: Option<u64>,
    pub body: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransportError {
    Timeout,
    Failed(String),
}

/// Injectable HTTP transport: the feed and package download go through it so flows can be
/// tested without network access.
pub trait UpdateTransport: Send + Sync {
    fn get<'a>(
        &'a self,
        url: &'a str,
        accept: &'a str,
        timeout_ms: u64,
    ) -> BoxFuture<'a, Result<HttpResponse, TransportError>>;
}

pub struct ReqwestTransport {
    client: reqwest::Client,
}

impl ReqwestTransport {
    pub fn new() -> Self {
        Self {
            client: reqwest::Client::new(),
        }
    }
}

impl Default for ReqwestTransport {
    fn default() -> Self {
        Self::new()
    }
}

impl UpdateTransport for ReqwestTransport {
    fn get<'a>(
        &'a self,
        url: &'a str,
        accept: &'a str,
        timeout_ms: u64,
    ) -> BoxFuture<'a, Result<HttpResponse, TransportError>> {
        Box::pin(async move {
            let request = self.client.get(url).header(reqwest::header::ACCEPT, accept);
            let exchange = async {
                let response = request.send().await?;
                let status = response.status().as_u16();
                let content_length = response
                    .headers()
                    .get(reqwest::header::CONTENT_LENGTH)
                    .and_then(|value| value.to_str().ok())
                    .and_then(|value| value.trim().parse::<u64>().ok());
                let body = response.bytes().await?.to_vec();
                Ok::<HttpResponse, reqwest::Error>(HttpResponse {
                    status,
                    content_length,
                    body,
                })
            };
            match tokio::time::timeout(Duration::from_millis(timeout_ms), exchange).await {
                Ok(Ok(response)) => Ok(response),
                Ok(Err(error)) => Err(TransportError::Failed(error.to_string())),
                Err(_) => Err(TransportError::Timeout),
            }
        })
    }
}
