//! `POST /call`: an uploaded voice note answered as NDJSON with text, spoken sentences and done.
use std::io;
use std::sync::{Arc, Mutex};

use axum::body::{Body, Bytes};
use axum::extract::State;
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode, Uri, header};
use axum::response::Response;
use base64::Engine;
use kou_protocol::{CallNdjsonEvent, PushEvent, PushMessageEvent, UserEvent, WavFormat};
use tokio::sync::mpsc;

use super::live_types::{CallAbort, CallServices, CallTurnRequest, ReplySink};
use super::sentences::take_sentences;
use crate::gateway::devices::now_ms;
use crate::gateway::event_store::EventStore;
use crate::gateway::http;
use crate::gateway::router::{Shared, is_authorized, query_param};
use crate::gateway::scope;
use crate::voice::spoken_text::spoken_text;

type Sink = mpsc::UnboundedSender<Result<Bytes, io::Error>>;

fn send_event(tx: &Sink, event: &CallNdjsonEvent) {
    if let Ok(line) = serde_json::to_string(event) {
        let _ = tx.send(Ok(Bytes::from(format!("{line}\n"))));
    }
}

fn sanitize_name(raw: &str) -> String {
    let replaced: String = raw
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || matches!(character, '_' | '.' | '-' | ' ') {
                character
            } else {
                '_'
            }
        })
        .collect();
    let chars: Vec<char> = replaced.chars().collect();
    let tail: String = chars[chars.len().saturating_sub(80)..].iter().collect();
    if tail.is_empty() {
        "call.m4a".to_owned()
    } else {
        tail
    }
}

struct UploadSink {
    tx: Sink,
    carry: Arc<Mutex<String>>,
}

impl ReplySink for UploadSink {
    fn message(&self, text: &str) {
        let delta = format!("{text}\n");
        send_event(
            &self.tx,
            &CallNdjsonEvent::Text {
                delta: delta.clone(),
            },
        );
        self.carry
            .lock()
            .expect("call upload text")
            .push_str(&delta);
    }

    fn tool(&self, _tool: &str, _detail: &str) {}
}

async fn speak_sentence(services: &CallServices, tx: &Sink, sentence: &str, spoken: &mut bool) {
    let words = spoken_text(sentence);
    if words.is_empty() {
        return;
    }
    *spoken = true;
    match services.speaker.speak(words).await {
        Ok(audio) => {
            let data = base64::engine::general_purpose::STANDARD.encode(&audio);
            send_event(
                tx,
                &CallNdjsonEvent::Audio {
                    format: WavFormat::Wav,
                    data,
                },
            );
        }
        Err(error) => {
            send_event(
                tx,
                &CallNdjsonEvent::Error {
                    message: format!("voice: {error}"),
                },
            );
        }
    }
}

fn append_message(events: &Option<Arc<EventStore>>, session_id: &str, text: &str) {
    if let Some(events) = events {
        let _ = events.append_new(PushEvent::Message(PushMessageEvent {
            id: 0,
            at: now_ms(),
            session_id: Some(session_id.to_owned()),
            call_id: None,
            text: text.to_owned(),
            reply_to: None,
            buttons: None,
            attachment: None,
            attachments: None,
        }));
    }
}

async fn run_upload(
    services: CallServices,
    text: String,
    session_id: String,
    events: Option<Arc<EventStore>>,
    tx: Sink,
) {
    let carry = Arc::new(Mutex::new(String::new()));
    let sink = Arc::new(UploadSink {
        tx: tx.clone(),
        carry: Arc::clone(&carry),
    });
    let request = CallTurnRequest {
        text,
        call_id: super::new_call_id(),
        session_id: Some(session_id.clone()),
        chat_session_id: Some(session_id.clone()),
        note: false,
        abort: CallAbort::new(),
        voice: None,
    };
    let result = services.responder.respond(request, sink).await;
    let final_text = match result {
        Ok(text) => text,
        Err(error) => {
            send_event(&tx, &CallNdjsonEvent::Error { message: error });
            String::new()
        }
    };
    let carry_text = std::mem::take(&mut *carry.lock().expect("call upload text"));
    let (sentences, rest) = take_sentences(&carry_text, 240);
    let mut spoken = false;
    for sentence in &sentences {
        speak_sentence(&services, &tx, sentence, &mut spoken).await;
    }
    if !rest.trim().is_empty() {
        speak_sentence(&services, &tx, rest.trim(), &mut spoken).await;
    }
    if !spoken && !final_text.trim().is_empty() {
        speak_sentence(&services, &tx, final_text.trim(), &mut spoken).await;
    }
    if !final_text.trim().is_empty() {
        append_message(&events, &session_id, &final_text);
    }
    send_event(&tx, &CallNdjsonEvent::Done { text: final_text });
}

pub async fn message_call(
    State(state): State<Shared>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(services) = state.call_pipeline.services() else {
        return http::error(
            StatusCode::SERVICE_UNAVAILABLE,
            "call mode is not configured",
        );
    };
    let session_id = match scope::resolve_session(&state, query_param(&uri, "sessionId").as_deref())
    {
        Ok(session_id) => session_id,
        Err(response) => return response,
    };
    let raw_name = query_param(&uri, "name").unwrap_or_else(|| "call.m4a".to_owned());
    let name = sanitize_name(&raw_name);
    if body.is_empty() {
        return http::error(StatusCode::BAD_REQUEST, "empty audio");
    }
    let text = match services.transcriber.transcribe(body.to_vec(), name).await {
        Ok(text) => text.trim().to_owned(),
        Err(_) => {
            return http::error(
                StatusCode::UNPROCESSABLE_ENTITY,
                "the audio could not be transcribed",
            );
        }
    };
    if let Some(events) = &state.events {
        let _ = events.append_new(PushEvent::User(UserEvent {
            id: 0,
            at: now_ms(),
            session_id: Some(session_id.clone()),
            text: text.clone(),
            reply_to: None,
            todo: None,
            attachment: None,
            attachments: None,
            upload_id: None,
        }));
    }
    let (tx, rx) = mpsc::unbounded_channel::<Result<Bytes, io::Error>>();
    send_event(&tx, &CallNdjsonEvent::Transcript { text: text.clone() });
    let events = state.events.clone();
    let worker = tx.clone();
    tokio::spawn(run_upload(services, text, session_id, events, worker));
    let stream = futures_util::stream::unfold(rx, |mut rx| async move {
        let item = rx.recv().await?;
        Some((item, rx))
    });
    let mut response = Response::new(Body::from_stream(stream));
    *response.status_mut() = StatusCode::OK;
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/x-ndjson; charset=utf-8"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        HeaderName::from_static("x-accel-buffering"),
        HeaderValue::from_static("no"),
    );
    headers.insert(header::CONNECTION, HeaderValue::from_static("keep-alive"));
    response
}
