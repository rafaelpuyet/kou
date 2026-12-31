// Dictation routes cancel their work when the client disconnects, and keep answering
// normally for clients that wait for the result.
#[path = "gateway_support.rs"]
mod support;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use futures_util::future::BoxFuture;
use http_body_util::BodyExt;
use kou::gateway::GatewayState;
use kou::gateway::build_router;
use kou::gateway::live::{LiveServices, forget_services, install_services};
use kou::voice::abort::AbortSignal;
use kou::voice::desktop_input::DesktopInput;
use kou::voice::dictation::{DictationDeps, DictationHandlers, DictationTranscribeFn};
use kou::voice::transcribe_core::{SttProvider, TranscribeResult, TranscribeRuntimeSettings};
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;
use tokio::net::TcpListener;
use tokio::sync::Notify;
use tower::ServiceExt;

fn install_dictation(rig: &support::Rig, handlers: DictationHandlers) {
    let data_dir = rig.dir.path().to_path_buf();
    let base = LiveServices::new(data_dir.clone(), data_dir.clone());
    install_services(
        &data_dir,
        Arc::new(LiveServices {
            voice: base.voice.clone(),
            memory: base.memory.clone(),
            voice_handlers: base.voice_handlers.clone(),
            dictation: Arc::new(handlers),
        }),
    );
}

fn local_runtime() -> Arc<dyn Fn() -> TranscribeRuntimeSettings + Send + Sync> {
    Arc::new(|| TranscribeRuntimeSettings {
        provider: Some(SttProvider::Local),
        ..TranscribeRuntimeSettings::default()
    })
}

type CapturedSignal = Arc<Mutex<Option<AbortSignal>>>;

fn blocking_transcriber(started: Arc<Notify>, captured: CapturedSignal) -> DictationTranscribeFn {
    Arc::new(move |_audio, opts| {
        let started = started.clone();
        let captured = captured.clone();
        Box::pin(async move {
            *captured.lock().unwrap() = opts.signal;
            started.notify_one();
            std::future::pending::<Result<TranscribeResult, String>>().await
        })
    })
}

struct BlockingDesktop {
    started: Arc<Notify>,
    captured: CapturedSignal,
}

impl DesktopInput for BlockingDesktop {
    fn is_available(&self) -> bool {
        true
    }

    fn foreground_window(&self) -> Option<u64> {
        Some(4242)
    }

    fn focus_window<'a>(&'a self, _window: u64) -> BoxFuture<'a, bool> {
        Box::pin(async { true })
    }

    fn paste_text<'a>(
        &'a self,
        _window: u64,
        _text: &'a str,
        signal: Option<&'a AbortSignal>,
    ) -> BoxFuture<'a, Result<(), String>> {
        *self.captured.lock().unwrap() = signal.cloned();
        self.started.notify_one();
        Box::pin(std::future::pending())
    }
}

async fn send_and_keep_open(
    addr: std::net::SocketAddr,
    token: &str,
    path: &str,
    body: &str,
) -> tokio::net::TcpStream {
    let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
    let request = format!(
        "POST {path} HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(request.as_bytes()).await.unwrap();
    stream.flush().await.unwrap();
    stream
}

async fn wait_aborted(captured: &CapturedSignal, what: &str) {
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if captured
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(AbortSignal::is_aborted)
            {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("{what} signal was not aborted after disconnect"));
}

async fn wait_started(started: &Notify, what: &str) {
    tokio::time::timeout(Duration::from_secs(2), started.notified())
        .await
        .unwrap_or_else(|_| panic!("{what} did not start"));
}

#[tokio::test]
async fn dropping_the_client_connection_aborts_transcribe_and_type() {
    let rig = support::new_rig(None, None);
    let transcribe_started = Arc::new(Notify::new());
    let type_started = Arc::new(Notify::new());
    let transcribe_signal: CapturedSignal = Arc::new(Mutex::new(None));
    let type_signal: CapturedSignal = Arc::new(Mutex::new(None));
    let handlers = DictationHandlers::new(DictationDeps {
        stt_runtime: local_runtime(),
        transcribe: Some(blocking_transcriber(
            transcribe_started.clone(),
            transcribe_signal.clone(),
        )),
        desktop: Some(Arc::new(BlockingDesktop {
            started: type_started.clone(),
            captured: type_signal.clone(),
        })),
        insert_limit_ms: None,
        on_prepare: None,
        on_release: None,
    });
    install_dictation(&rig, handlers);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let state = rig.state.clone();
    tokio::spawn(async move {
        let _ = axum::serve(listener, build_router(state)).await;
    });

    let transcribe_stream = send_and_keep_open(
        addr,
        &rig.token,
        "/dictation/transcribe",
        r#"{"audioBase64":"AQ=="}"#,
    )
    .await;
    wait_started(&transcribe_started, "transcribe").await;
    drop(transcribe_stream);
    wait_aborted(&transcribe_signal, "transcribe").await;

    let type_stream = send_and_keep_open(
        addr,
        &rig.token,
        "/dictation/type",
        r#"{"text":"hola","window":4242}"#,
    )
    .await;
    wait_started(&type_started, "type").await;
    drop(type_stream);
    wait_aborted(&type_signal, "type").await;

    forget_services(rig.dir.path());
}

struct RecordingDesktop {
    signals: CapturedSignal,
}

impl DesktopInput for RecordingDesktop {
    fn is_available(&self) -> bool {
        true
    }

    fn foreground_window(&self) -> Option<u64> {
        Some(4242)
    }

    fn focus_window<'a>(&'a self, _window: u64) -> BoxFuture<'a, bool> {
        Box::pin(async { true })
    }

    fn paste_text<'a>(
        &'a self,
        _window: u64,
        _text: &'a str,
        signal: Option<&'a AbortSignal>,
    ) -> BoxFuture<'a, Result<(), String>> {
        *self.signals.lock().unwrap() = signal.cloned();
        Box::pin(async { Ok(()) })
    }
}

async fn post_json(
    state: Arc<GatewayState>,
    token: &str,
    path: &str,
    body: &str,
) -> (StatusCode, String, Value) {
    let request = Request::builder()
        .method("POST")
        .uri(path)
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json")
        .body(Body::from(body.as_bytes().to_vec()))
        .unwrap();
    let response = build_router(state).oneshot(request).await.unwrap();
    let status = response.status();
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        content_type,
        serde_json::from_slice(&bytes).unwrap(),
    )
}

#[tokio::test]
async fn normal_dictation_requests_finish_without_aborting() {
    let rig = support::new_rig(None, None);
    let transcribe_signal: CapturedSignal = Arc::new(Mutex::new(None));
    let type_signal: CapturedSignal = Arc::new(Mutex::new(None));
    let observed_transcribe = transcribe_signal.clone();
    let handlers = DictationHandlers::new(DictationDeps {
        stt_runtime: local_runtime(),
        transcribe: Some(Arc::new(move |_audio, opts| {
            *observed_transcribe.lock().unwrap() = opts.signal.clone();
            Box::pin(async {
                Ok(TranscribeResult::Ok {
                    text: " hola\r\nmundo ".to_owned(),
                    provider: Some("local".to_owned()),
                })
            })
        })),
        desktop: Some(Arc::new(RecordingDesktop {
            signals: type_signal.clone(),
        })),
        insert_limit_ms: None,
        on_prepare: None,
        on_release: None,
    });
    install_dictation(&rig, handlers);

    let (status, content_type, transcribed) = post_json(
        rig.state.clone(),
        &rig.token,
        "/dictation/transcribe",
        r#"{"audioBase64":"AQ=="}"#,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(content_type.starts_with("application/json"));
    assert_eq!(transcribed, json!({"ok": true, "text": "hola mundo"}));

    let (status, content_type, typed) = post_json(
        rig.state.clone(),
        &rig.token,
        "/dictation/type",
        r#"{"text":"hola","window":4242}"#,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(content_type.starts_with("application/json"));
    assert_eq!(typed, json!({"ok": true, "text": "hola"}));

    for captured in [&transcribe_signal, &type_signal] {
        let signal = captured.lock().unwrap();
        let signal = signal.as_ref().expect("route passed a signal");
        assert!(!signal.is_aborted());
    }
    forget_services(rig.dir.path());
}
