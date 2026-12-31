//! `/call`: an uploaded voice note answered as NDJSON with transcript, text, audio and done.
use std::collections::HashSet;
use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use axum::routing::post;
use kou::gateway::call::live_audio::wav;
use kou::gateway::call::{
    CallPipeline, CallResponder, CallSpeaker, CallTranscriber, CallTurnRequest,
    EnergyDetectorFactory, LiveCallOptions, LiveCallPipeline, ReplySink, message_call,
};
use kou::gateway::{CallRegistry, DefaultCallPipeline, GatewayState, TicketStore};
use serde_json::Value;

const TOKEN: &str = "device-token";

struct Transcriber;

impl CallTranscriber for Transcriber {
    fn transcribe(
        &self,
        _wav: Vec<u8>,
        _name: String,
    ) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send>> {
        Box::pin(async { Ok("hola, ¿cómo estás?".to_owned()) })
    }
}

struct Speaker {
    spoken: Arc<Mutex<Vec<String>>>,
}

impl CallSpeaker for Speaker {
    fn speak(&self, text: String) -> Pin<Box<dyn Future<Output = Result<Vec<u8>, String>> + Send>> {
        self.spoken.lock().unwrap().push(text);
        Box::pin(async { Ok(wav(&vec![0u8; 6400])) })
    }
}

struct Responder;

impl CallResponder for Responder {
    fn respond(
        &self,
        _request: CallTurnRequest,
        sink: Arc<dyn ReplySink>,
    ) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send>> {
        Box::pin(async move {
            sink.message("Hola.");
            sink.message("Te escucho.");
            Ok("Hola. Te escucho.".to_owned())
        })
    }
}

fn state(pipeline: Arc<dyn CallPipeline>) -> Arc<GatewayState> {
    Arc::new(GatewayState {
        version: "0.21.0".to_owned(),
        min_android_version_code: 1055,
        instance_id: "instance-1".to_owned(),
        instance_name: None,
        devices: Arc::new(HashSet::from([TOKEN.to_owned()])),
        tickets: TicketStore::default(),
        host_admin_token: None,
        pairing: None,
        device_admin: None,
        events: None,
        sessions: None,
        model_profiles: Vec::new(),
        turn_runner: None,
        data_dir: None,
        cwd: None,
        google: None,
        setup: None,
        call_pipeline: pipeline,
        calls: Arc::new(CallRegistry::new()),
    })
}

async fn serve(state: Arc<GatewayState>) -> SocketAddr {
    let app = axum::Router::new()
        .route("/call", post(message_call))
        .with_state(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    addr
}

#[tokio::test]
async fn call_upload_streams_transcript_text_audio_and_done() {
    let spoken = Arc::new(Mutex::new(Vec::new()));
    let mut options = LiveCallOptions::new(
        Arc::new(Transcriber),
        Arc::new(Speaker {
            spoken: spoken.clone(),
        }),
        Arc::new(Responder),
    );
    options.detector = Arc::new(EnergyDetectorFactory::default());
    let addr = serve(state(Arc::new(LiveCallPipeline::new(options)))).await;
    let client = reqwest::Client::new();
    let url = format!("http://{addr}/call?name=llamada.m4a&sessionId=kou");
    assert_eq!(
        client
            .post(&url)
            .body(vec![1u8, 2, 3])
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    let response = client
        .post(&url)
        .bearer_auth(TOKEN)
        .header("content-type", "audio/mp4")
        .body(vec![1u8, 2, 3])
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(
        response.headers().get("content-type").unwrap(),
        "application/x-ndjson; charset=utf-8"
    );
    let text = response.text().await.unwrap();
    let events: Vec<Value> = text
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let types: Vec<&str> = events
        .iter()
        .map(|event| event["type"].as_str().unwrap())
        .collect();
    assert_eq!(
        types,
        vec!["transcript", "text", "text", "audio", "audio", "done"]
    );
    assert_eq!(events[0]["text"], "hola, ¿cómo estás?");
    assert_eq!(events[1]["delta"], "Hola.\n");
    assert_eq!(events[2]["delta"], "Te escucho.\n");
    assert_eq!(events[5]["text"], "Hola. Te escucho.");
    assert_eq!(
        *spoken.lock().unwrap(),
        vec!["Hola.".to_owned(), "Te escucho.".to_owned()]
    );
    let audio = base64::Engine::decode(
        &base64::engine::general_purpose::STANDARD,
        events[3]["data"].as_str().unwrap(),
    )
    .unwrap();
    assert_eq!(&audio[0..4], b"RIFF");

    let empty = client
        .post(&url)
        .bearer_auth(TOKEN)
        .body(Vec::new())
        .send()
        .await
        .unwrap();
    assert_eq!(empty.status(), 400);
    let unavailable = serve(state(Arc::new(DefaultCallPipeline))).await;
    let response = client
        .post(format!("http://{unavailable}/call?name=a.wav"))
        .bearer_auth(TOKEN)
        .body(vec![1u8])
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 503);
}
