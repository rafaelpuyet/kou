//! Live call pipeline over the WebSocket and direct session: speech, reply, mute and interrupt.
use std::collections::HashSet;
use std::future::Future;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use kou::gateway::call::live_audio::wav;
use kou::gateway::call::{
    CallPipeline, CallResponder, CallSpeaker, CallTranscriber, CallTurnRequest,
    EnergyDetectorFactory, LiveCallOptions, LiveCallPipeline, ReplySink,
};
use kou::gateway::event_store::EventStore;
use kou::gateway::{CallRegistry, GatewayState, TicketStore, build_router};
use serde_json::Value;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

const TOKEN: &str = "device-token";

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

struct FixedTranscriber(String);

impl CallTranscriber for FixedTranscriber {
    fn transcribe(
        &self,
        _wav: Vec<u8>,
        _name: String,
    ) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send>> {
        let text = self.0.clone();
        Box::pin(async move { Ok(text) })
    }
}

struct FixedSpeaker(Vec<u8>);

impl CallSpeaker for FixedSpeaker {
    fn speak(
        &self,
        _text: String,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<u8>, String>> + Send>> {
        let audio = self.0.clone();
        Box::pin(async move { Ok(audio) })
    }
}

struct ScriptedResponder {
    messages: Vec<String>,
    final_text: String,
    wait_abort: bool,
}

impl CallResponder for ScriptedResponder {
    fn respond(
        &self,
        request: CallTurnRequest,
        sink: Arc<dyn ReplySink>,
    ) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send>> {
        let messages = self.messages.clone();
        let final_text = self.final_text.clone();
        let wait_abort = self.wait_abort;
        Box::pin(async move {
            if wait_abort {
                request.abort.cancelled().await;
                return Err("interrupted".to_owned());
            }
            for message in messages {
                sink.message(&message);
            }
            Ok(final_text)
        })
    }
}

fn state(
    pipeline: Arc<dyn CallPipeline>,
    dir: Option<PathBuf>,
    events: Option<Arc<EventStore>>,
) -> Arc<GatewayState> {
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
        events,
        sessions: None,
        model_profiles: Vec::new(),
        turn_runner: None,
        data_dir: dir,
        cwd: None,
        google: None,
        setup: None,
        call_pipeline: pipeline,
        calls: Arc::new(CallRegistry::new()),
    })
}

fn call_options(transcriber: &str, messages: &[&str], dir: Option<PathBuf>) -> LiveCallOptions {
    let speaker = FixedSpeaker(wav(&vec![0u8; 6400]));
    let mut options = LiveCallOptions::new(
        Arc::new(FixedTranscriber(transcriber.to_owned())),
        Arc::new(speaker),
        Arc::new(ScriptedResponder {
            messages: messages.iter().map(|text| (*text).to_owned()).collect(),
            final_text: String::new(),
            wait_abort: false,
        }),
    );
    options.detector = Arc::new(EnergyDetectorFactory { threshold: 0.02 });
    if let Some(dir) = dir {
        options.data_dir = Some(dir);
    }
    options
}

async fn serve(state: Arc<GatewayState>) -> SocketAddr {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, build_router(state)).await;
    });
    addr
}

async fn connect(addr: SocketAddr, path: &str) -> Socket {
    let mut request = format!("ws://{addr}{path}").into_client_request().unwrap();
    request
        .headers_mut()
        .insert("Authorization", format!("Bearer {TOKEN}").parse().unwrap());
    connect_async(request).await.unwrap().0
}

async fn message(socket: &mut Socket) -> Message {
    tokio::time::timeout(Duration::from_secs(3), socket.next())
        .await
        .expect("timed out waiting for socket frame")
        .expect("socket closed")
        .expect("socket error")
}

async fn wait_event(socket: &mut Socket, kind: &str) -> Value {
    for _ in 0..50 {
        match message(socket).await {
            Message::Text(text) => {
                let event: Value = serde_json::from_str(text.as_str()).unwrap();
                if event["type"] == kind {
                    return event;
                }
            }
            Message::Ping(_) | Message::Pong(_) => continue,
            other => panic!("expected event {kind}, got {other:?}"),
        }
    }
    panic!("event {kind} was not received");
}

async fn collect_until(socket: &mut Socket, kind: &str) -> Vec<Value> {
    let mut events = Vec::new();
    loop {
        match message(socket).await {
            Message::Text(text) => {
                let event: Value = serde_json::from_str(text.as_str()).unwrap();
                let last = event["type"] == kind;
                events.push(event);
                if last {
                    return events;
                }
            }
            Message::Ping(_) | Message::Pong(_) => continue,
            other => panic!("expected JSON event, got {other:?}"),
        }
    }
}

fn speech_frames(frames: usize) -> Vec<u8> {
    let mut pcm = Vec::with_capacity(frames * 1024);
    for index in 0..frames * 512 {
        let sample: i16 = if index % 2 == 0 { 8000 } else { -8000 };
        pcm.extend_from_slice(&sample.to_le_bytes());
    }
    pcm
}

fn silence_frames(frames: usize) -> Vec<u8> {
    vec![0u8; frames * 1024]
}

#[tokio::test]
async fn live_call_ws_streams_transcript_messages_audio_and_records_it() {
    let dir = tempfile::tempdir().unwrap();
    let options = call_options(
        "hola, ¿me escuchás?",
        &["Hola.", "Te escucho."],
        Some(dir.path().to_path_buf()),
    );
    let pipeline: Arc<dyn CallPipeline> = Arc::new(LiveCallPipeline::new(options));
    let state = state(pipeline, Some(dir.path().to_path_buf()), None);
    let addr = serve(state).await;
    let mut ws = connect(addr, "/call/live?sessionId=kou").await;
    let ready = wait_event(&mut ws, "ready").await;
    assert_eq!(ready["voiceReady"], true);
    let call_id = ready["callId"].as_str().unwrap().to_owned();

    let mut pcm = speech_frames(8);
    pcm.extend_from_slice(&silence_frames(40));
    ws.send(Message::Binary(pcm.into())).await.unwrap();
    let events = collect_until(&mut ws, "done").await;
    let types: Vec<&str> = events
        .iter()
        .map(|event| event["type"].as_str().unwrap())
        .collect();
    let pos = |kind: &str| types.iter().position(|item| *item == kind).unwrap();
    assert!(pos("speech-pending") < pos("speech-start"));
    assert!(pos("speech-start") < pos("speech-end"));
    assert!(pos("speech-end") < pos("transcript"));
    assert!(pos("transcript") < pos("done"));
    let transcript = events
        .iter()
        .find(|event| event["type"] == "transcript")
        .unwrap();
    assert_eq!(transcript["text"], "hola, ¿me escuchás?");
    let messages: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "message")
        .collect();
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[0]["text"], "Hola.");
    assert_eq!(messages[1]["text"], "Te escucho.");
    let audio: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "audio")
        .collect();
    assert_eq!(audio.len(), 2);
    let decoded = base64::Engine::decode(
        &base64::engine::general_purpose::STANDARD,
        audio[0]["data"].as_str().unwrap(),
    )
    .unwrap();
    assert_eq!(&decoded[0..4], b"RIFF");
    let done = events.last().unwrap();
    assert_eq!(done["text"], "Te escucho.");
    assert_eq!(done["messages"].as_array().unwrap().len(), 2);
    assert_eq!(done["messages"][0]["id"], "1:1");

    ws.close(None).await.unwrap();
    let status_url = format!("http://{addr}/call/status");
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let status: Value = reqwest::Client::new()
            .get(&status_url)
            .bearer_auth(TOKEN)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if status["available"] == true && status["busy"] == false {
            break;
        }
        assert!(Instant::now() < deadline, "call did not finish: {status}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let client = reqwest::Client::new();
    let audio_url = format!("http://{addr}/call/audio?id={call_id}");
    assert_eq!(client.get(&audio_url).send().await.unwrap().status(), 401);
    let response = client
        .get(&audio_url)
        .bearer_auth(TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(response.headers().get("content-type").unwrap(), "audio/ogg");
    let stored = response.bytes().await.unwrap();
    assert_eq!(&stored[0..4], b"OggS");
    assert!(stored.windows(8).any(|window| window == b"OpusHead"));
    let page_end = 28 + stored[27] as usize;
    assert_eq!(stored[28 + 9], 2);
    let partial = client
        .get(&audio_url)
        .bearer_auth(TOKEN)
        .header("range", "bytes=0-3")
        .send()
        .await
        .unwrap();
    assert_eq!(partial.status(), 206);
    assert_eq!(
        partial
            .headers()
            .get("content-range")
            .unwrap()
            .to_str()
            .unwrap(),
        format!("bytes 0-3/{}", stored.len())
    );
    assert_eq!(partial.bytes().await.unwrap().as_ref(), b"OggS");
    let mono = client
        .get(format!("{audio_url}&mono=1"))
        .bearer_auth(TOKEN)
        .send()
        .await
        .unwrap()
        .bytes()
        .await
        .unwrap();
    assert_eq!(mono[28 + 9], 1);
    assert_eq!(mono.len(), stored.len());
    assert_ne!(mono.as_ref(), stored.as_ref());
    assert_eq!(page_end, 28 + (mono[27] as usize));
    let db = rusqlite::Connection::open(dir.path().join("kou.db")).unwrap();
    let (duration, path): (i64, String) = db
        .query_row(
            "SELECT duration_ms, path FROM calls WHERE id = ?1 AND ended_at IS NOT NULL",
            [&call_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert!(duration > 0);
    assert!(path.ends_with(".opus"));
}

#[tokio::test]
async fn what_a_chat_receives_during_a_call_belongs_to_it_and_is_announced() {
    let dir = tempfile::tempdir().unwrap();
    let mut options = call_options("hola", &[], Some(dir.path().to_path_buf()));
    let held = Arc::new(AtomicBool::new(false));
    let holding = held.clone();
    options.language = Some(Arc::new(|| "es-CL".to_owned()));
    options.warm_voice = Some(Arc::new(|| Box::pin(async { Ok(()) })));
    options.hold_voice = Some(Arc::new(move || {
        holding.store(true, Ordering::SeqCst);
        let held = holding.clone();
        Box::new(move || held.store(false, Ordering::SeqCst))
    }));
    let events = Arc::new(EventStore::in_memory().unwrap());
    let state = state(
        Arc::new(LiveCallPipeline::new(options)),
        Some(dir.path().to_path_buf()),
        Some(events.clone()),
    );
    kou::gateway::call::routes::configure_invites(&state);
    let addr = serve(state).await;
    let mut ws = connect(addr, "/call/live?sessionId=kou").await;
    let ready = wait_event(&mut ws, "ready").await;
    assert_eq!(ready["voiceReady"], false);
    wait_event(&mut ws, "voice-ready").await;
    assert!(held.load(Ordering::SeqCst));

    let handoff = |session: &str| {
        serde_json::from_value(serde_json::json!({
            "kind": "handoff", "id": 0, "at": 1, "sessionId": session,
            "handoffId": format!("h-{session}"), "message": "Sign in", "expiresAt": 9_999_999_999_999_i64
        }))
        .unwrap()
    };
    events.append_new(handoff("other")).unwrap();
    events.append_new(handoff("kou")).unwrap();
    let said = wait_event(&mut ws, "message").await;
    assert_eq!(
        said["text"],
        "Necesito que tomes el control del navegador en la pantalla."
    );
    let items = events
        .call_items(ready["callId"].as_str().unwrap())
        .unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].title.as_deref(), Some("Sign in"));

    ws.close(None).await.unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while held.load(Ordering::SeqCst) {
        assert!(Instant::now() < deadline, "the voice was not released");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}
