use std::sync::Arc;

use crate::voice::cohere_transcribe::BoxFuture;

#[derive(Debug, Clone)]
pub struct VoiceHttpRequest {
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct VoiceHttpResponse {
    pub status: u16,
    pub body: Vec<u8>,
}

pub trait VoiceHttp: Send + Sync {
    fn send<'a>(
        &'a self,
        request: VoiceHttpRequest,
    ) -> BoxFuture<'a, Result<VoiceHttpResponse, String>>;
}

pub struct ReqwestHttp {
    client: reqwest::Client,
}

impl ReqwestHttp {
    pub fn new(client: reqwest::Client) -> Self {
        Self { client }
    }
}

impl VoiceHttp for ReqwestHttp {
    fn send<'a>(
        &'a self,
        request: VoiceHttpRequest,
    ) -> BoxFuture<'a, Result<VoiceHttpResponse, String>> {
        Box::pin(async move {
            let mut builder = self.client.post(&request.url);
            for (name, value) in &request.headers {
                builder = builder.header(name, value);
            }
            let response = builder
                .body(request.body)
                .send()
                .await
                .map_err(|error| error.to_string())?;
            let status = response.status().as_u16();
            let body = response
                .bytes()
                .await
                .map_err(|error| error.to_string())?
                .to_vec();
            Ok(VoiceHttpResponse { status, body })
        })
    }
}

pub fn default_http() -> Arc<dyn VoiceHttp> {
    Arc::new(ReqwestHttp::new(reqwest::Client::new()))
}
