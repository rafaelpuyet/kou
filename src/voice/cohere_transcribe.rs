use std::future::Future;
use std::pin::Pin;

use crate::voice::audio_chunks::{ChunkLimits, split_audio_for_transcription};

const CHUNK_SECONDS: f64 = 35.0;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Debug, Clone)]
pub struct HttpPost {
    pub url: String,
    pub content_type: String,
    pub body: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct HttpReply {
    pub status: u16,
    pub body: String,
}

pub trait HttpTransport: Send + Sync {
    fn post<'a>(&'a self, request: HttpPost) -> BoxFuture<'a, Result<HttpReply, String>>;
}

pub struct ReqwestTransport {
    client: reqwest::Client,
}

impl ReqwestTransport {
    pub fn new(client: reqwest::Client) -> Self {
        Self { client }
    }
}

impl HttpTransport for ReqwestTransport {
    fn post<'a>(&'a self, request: HttpPost) -> BoxFuture<'a, Result<HttpReply, String>> {
        Box::pin(async move {
            let response = self
                .client
                .post(&request.url)
                .header(reqwest::header::CONTENT_TYPE, request.content_type)
                .body(request.body)
                .send()
                .await
                .map_err(|error| format!("Local Cohere STT request failed: {error}"))?;
            let status = response.status().as_u16();
            let body = response.text().await.unwrap_or_default();
            Ok(HttpReply { status, body })
        })
    }
}

fn push_field(body: &mut Vec<u8>, boundary: &str, name: &str, value: &str) {
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n"
        )
        .as_bytes(),
    );
}

fn multipart_body(boundary: &str, audio: &[u8], model: &str, language: Option<&str>) -> Vec<u8> {
    let mut body = Vec::with_capacity(audio.len() + 512);
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"audio.wav\"\r\nContent-Type: audio/wav\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(audio);
    body.extend_from_slice(b"\r\n");
    push_field(&mut body, boundary, "model", model);
    push_field(&mut body, boundary, "response_format", "json");
    // Greedy decoding: the server defaults to temperature 0.8, which makes the model
    // hallucinate words and punctuation on short, silent or ambiguous pieces.
    push_field(&mut body, boundary, "temperature", "0");
    if let Some(language) = language.map(str::trim).filter(|value| !value.is_empty()) {
        push_field(&mut body, boundary, "language", language);
    }
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    body
}

fn truncate_chars(value: &str, limit: usize) -> String {
    value.chars().take(limit).collect()
}

pub struct CohereRequestOpts<'a> {
    pub base_url: &'a str,
    pub model: &'a str,
    pub transport: &'a dyn HttpTransport,
}

/// Splits 16 kHz samples into <=35 s pieces and transcribes each one through the local server.
pub async fn transcribe_cohere_samples(
    samples: &[f32],
    language: Option<&str>,
    opts: &CohereRequestOpts<'_>,
) -> Result<String, String> {
    let wav = crate::voice::audio::encode_wav16(samples, 16_000);
    let chunks = split_audio_for_transcription(
        &wav,
        "audio.wav",
        &ChunkLimits {
            max_seconds: Some(CHUNK_SECONDS),
            max_bytes: None,
        },
        None,
    );
    let base_url = opts.base_url.trim_end_matches('/');
    let mut texts = Vec::new();
    for chunk in chunks {
        let boundary = format!(
            "----kou{:016x}{:016x}",
            rand::random::<u64>(),
            rand::random::<u64>()
        );
        let body = multipart_body(&boundary, &chunk.bytes, opts.model, language);
        let reply = opts
            .transport
            .post(HttpPost {
                url: format!("{base_url}/v1/audio/transcriptions"),
                content_type: format!("multipart/form-data; boundary={boundary}"),
                body,
            })
            .await?;
        if !(200..300).contains(&reply.status) {
            let detail = reply.body.trim();
            let suffix = if detail.is_empty() {
                String::new()
            } else {
                format!(": {}", truncate_chars(detail, 500))
            };
            return Err(format!("Local Cohere STT HTTP {}{suffix}", reply.status));
        }
        let data: serde_json::Value = serde_json::from_str(&reply.body)
            .map_err(|error| format!("Local Cohere STT returned invalid JSON: {error}"))?;
        let text = data
            .get("text")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .trim();
        if !text.is_empty() {
            texts.push(text.to_owned());
        }
    }
    Ok(texts.join(" "))
}
