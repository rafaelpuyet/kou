use crate::voice::http::{VoiceHttpRequest, default_http};
use crate::voice::settings::openai_endpoint;
use crate::voice::transcribe_core::TranscribeOpts;

fn append_field(body: &mut Vec<u8>, boundary: &str, name: &str, value: &str) {
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n"
        )
        .as_bytes(),
    );
}

pub(crate) async fn transcribe_openai(
    audio: &[u8],
    opts: &TranscribeOpts,
    key: &str,
    model: &str,
    base_url: &str,
) -> Result<String, String> {
    if audio.is_empty() {
        return Err("empty audio: nothing to transcribe".to_owned());
    }
    if base_url.trim().is_empty() {
        return Err("OpenAI-compatible STT requires a base URL".to_owned());
    }
    if model.trim().is_empty() {
        return Err("OpenAI-compatible STT requires a model (for example whisper-1)".to_owned());
    }
    let filename = opts
        .filename
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("audio.wav");
    let boundary = format!(
        "----kou{:016x}{:016x}",
        rand::random::<u64>(),
        rand::random::<u64>()
    );
    let mut body = Vec::with_capacity(audio.len() + 512);
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\nContent-Type: application/octet-stream\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(audio);
    body.extend_from_slice(b"\r\n");
    append_field(&mut body, &boundary, "model", model.trim());
    if let Some(language) = opts
        .language
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        append_field(&mut body, &boundary, "language", language);
    }
    append_field(&mut body, &boundary, "response_format", "json");
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    let mut headers = vec![(
        "content-type".to_owned(),
        format!("multipart/form-data; boundary={boundary}"),
    )];
    if !key.is_empty() {
        headers.push(("Authorization".to_owned(), format!("Bearer {key}")));
    }
    let http = opts.http.clone().unwrap_or_else(default_http);
    let response = http
        .send(VoiceHttpRequest {
            url: openai_endpoint(base_url, "/audio/transcriptions"),
            headers,
            body,
        })
        .await?;
    if !(200..300).contains(&response.status) {
        let detail = String::from_utf8_lossy(&response.body);
        let detail: String = detail.chars().take(500).collect();
        return Err(if detail.is_empty() {
            format!("OpenAI-compatible STT HTTP {}", response.status)
        } else {
            format!("OpenAI-compatible STT HTTP {}: {detail}", response.status)
        });
    }
    let data: serde_json::Value = serde_json::from_slice(&response.body)
        .map_err(|error| format!("OpenAI-compatible STT returned invalid JSON: {error}"))?;
    let text = data.get("text").and_then(serde_json::Value::as_str);
    match text {
        Some(text) if !text.trim().is_empty() => Ok(text.to_owned()),
        _ => Err("OpenAI-compatible STT returned empty text".to_owned()),
    }
}
