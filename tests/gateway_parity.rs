// Gateway parity: update flow and remote-access tunnel over HTTP.
#[path = "gateway_parity_support.rs"]
mod support;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use axum::http::StatusCode;
use kou::gateway::devices::{DeviceStore, StoreTokens, now_ms};
use kou::gateway::tunnel_routes::{
    TunnelCancel, TunnelReady, TunnelRunner, forget_tunnel, install_tunnel_runner,
};
use kou::gateway::update_routes::{forget_update_service, install_update_service};
use kou::gateway::{PushDevices, PushPairing};
use kou::update::{
    BoxFuture as UpdateFuture, HttpResponse, TransportError, UpdateError, UpdateService,
    UpdateServiceOptions, UpdateTransport,
};
use serde_json::{Value, json};

use support::{ADMIN, StubUpdateTransport, TOKEN, base_state, call, raw, signed_manifest};

#[tokio::test]
async fn update_status_caches_refreshes_and_applies_through_the_service() {
    let dir = tempfile::tempdir().unwrap();
    let (body, public_key) = signed_manifest();
    let fetches = Arc::new(AtomicUsize::new(0));
    let applied = Arc::new(AtomicUsize::new(0));
    let applied_closure = applied.clone();
    let service = UpdateService::new(UpdateServiceOptions {
        current: Some("1.0.0".to_owned()),
        feed_url: Some("https://feed.example.test/kou-update.json".to_owned()),
        update_public_key: Some(public_key),
        transport: Some(Arc::new(StubUpdateTransport {
            fetches: fetches.clone(),
            body,
        })),
        apply: Some(Arc::new(move |_manifest, _report| {
            applied_closure.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Ok::<(), UpdateError>(()) })
        })),
        ..UpdateServiceOptions::default()
    });
    install_update_service(dir.path(), Arc::new(service));
    let state = Arc::new(base_state(Some(dir.path())));

    let (status, _) = call(state.clone(), "GET", "/update", None, "").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, update) = call(state.clone(), "GET", "/update", Some(TOKEN), "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(update["current"], "1.0.0");
    assert_eq!(update["latest"], "99.0.0");
    assert_eq!(update["notes"], "Refresh");
    assert_eq!(
        (update["available"].as_bool(), update["canUpdate"].as_bool()),
        (Some(true), Some(true))
    );
    assert_eq!(update["state"], "idle");
    assert_eq!(fetches.load(Ordering::SeqCst), 1);
    let _ = call(state.clone(), "GET", "/update", Some(TOKEN), "").await;
    assert_eq!(fetches.load(Ordering::SeqCst), 1, "cached inside the ttl");
    let _ = call(state.clone(), "GET", "/update?refresh=1", Some(TOKEN), "").await;
    assert_eq!(
        fetches.load(Ordering::SeqCst),
        2,
        "refresh=1 forces a fetch"
    );

    let (status, started) = call(state.clone(), "POST", "/update", Some(TOKEN), "").await;
    assert_eq!(status, StatusCode::ACCEPTED);
    assert_eq!(started["state"], "applying");
    assert_eq!(applied.load(Ordering::SeqCst), 1);
    let (status, again) = call(state.clone(), "POST", "/update", Some(TOKEN), "").await;
    assert_eq!(status, StatusCode::ACCEPTED);
    assert_eq!(again["state"], "applying");
    assert_eq!(
        applied.load(Ordering::SeqCst),
        1,
        "applying is not repeated"
    );

    let wrong = raw(
        state.clone(),
        "GET",
        "/update",
        None,
        Some(("x-kou-host-token", "wrong")),
        "",
    )
    .await;
    assert_eq!(wrong.0, StatusCode::FORBIDDEN);
    let host = raw(
        state.clone(),
        "GET",
        "/update",
        None,
        Some(("x-kou-host-token", ADMIN)),
        "",
    )
    .await;
    assert_eq!(host.0, StatusCode::OK);
    forget_update_service(dir.path());
}

#[tokio::test]
async fn update_reports_feed_errors_and_unavailable_instances() {
    let unavailable = Arc::new(base_state(None));
    let (status, minimal) = call(unavailable.clone(), "GET", "/update", Some(TOKEN), "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        (
            minimal["current"].as_str(),
            minimal["latest"].clone(),
            minimal["state"].as_str()
        ),
        (Some(env!("CARGO_PKG_VERSION")), Value::Null, Some("idle"))
    );
    let (status, body) = call(unavailable.clone(), "POST", "/update", Some(TOKEN), "").await;
    assert_eq!(status, StatusCode::NOT_IMPLEMENTED);
    assert_eq!(body["error"], "updates are not available on this instance");

    let dir = tempfile::tempdir().unwrap();
    struct Offline;
    impl UpdateTransport for Offline {
        fn get<'a>(
            &'a self,
            _: &'a str,
            _: &'a str,
            _: u64,
        ) -> UpdateFuture<'a, Result<HttpResponse, TransportError>> {
            Box::pin(async { Err(TransportError::Failed("network down".to_owned())) })
        }
    }
    install_update_service(
        dir.path(),
        Arc::new(UpdateService::new(UpdateServiceOptions {
            current: Some("1.0.0".to_owned()),
            transport: Some(Arc::new(Offline)),
            apply: Some(Arc::new(|_, _| {
                Box::pin(async { Ok::<(), UpdateError>(()) })
            })),
            ..UpdateServiceOptions::default()
        })),
    );
    let state = Arc::new(base_state(Some(dir.path())));
    let (status, failed) = call(state.clone(), "GET", "/update", Some(TOKEN), "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        (failed["available"].as_bool(), failed["latest"].clone()),
        (Some(false), Value::Null)
    );
    assert_eq!(failed["error"], "network down");
    let (status, refused) = call(state, "POST", "/update", Some(TOKEN), "").await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(refused["error"], "No update is available.");
    forget_update_service(dir.path());
}

fn paired_tunnel_state(dir: &std::path::Path) -> (Arc<kou::gateway::GatewayState>, String) {
    let store = Arc::new(DeviceStore::in_memory().unwrap());
    let code = store.new_pair_code(now_ms()).unwrap();
    let kou::gateway::PairOutcome::Paired(paired) =
        store.redeem(&code, "Phone", None, now_ms(), 5).unwrap()
    else {
        panic!("expected pairing");
    };
    let token = paired.token.clone();
    let mut state = base_state(Some(dir));
    state.devices = Arc::new(StoreTokens(store.clone()));
    state.pairing = Some(Arc::new(PushPairing::new(
        store.clone(),
        "instance-1",
        "key",
    )));
    state.device_admin = Some(Arc::new(PushDevices::new(store)));
    (Arc::new(state), token)
}

#[tokio::test]
async fn tunnel_toggles_state_runs_the_injected_runner_and_persists_the_choice() {
    let dir = tempfile::tempdir().unwrap();
    let (state, token) = paired_tunnel_state(dir.path());

    let cancel_slot: Arc<Mutex<Option<TunnelCancel>>> = Arc::new(Mutex::new(None));
    let ready_slot: Arc<Mutex<Option<TunnelReady>>> = Arc::new(Mutex::new(None));
    let cancel_capture = cancel_slot.clone();
    let ready_capture = ready_slot.clone();
    let runner: TunnelRunner = Arc::new(move |_dir, port, cancel, ready| {
        assert_eq!(port, 8788);
        *cancel_capture.lock().unwrap() = Some(cancel.clone());
        *ready_capture.lock().unwrap() = Some(ready);
        Box::pin(async move { cancel.cancelled().await })
    });
    install_tunnel_runner(dir.path(), 8788, runner);

    let (status, _) = call(state.clone(), "GET", "/tunnel", None, "").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = call(state.clone(), "POST", "/tunnel/code", None, "{}").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, initial) = call(state.clone(), "GET", "/tunnel", Some(&token), "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        (initial["available"].as_bool(), initial["enabled"].as_bool()),
        (Some(true), Some(false))
    );
    assert!(initial["url"].is_null());
    assert!(
        initial["code"]
            .as_str()
            .is_some_and(|code| !code.is_empty())
    );
    assert!(initial["expiresAt"].as_i64().is_some());

    let (status, enabled) = call(
        state.clone(),
        "POST",
        "/tunnel",
        Some(&token),
        r#"{"enabled":true}"#,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        (enabled["enabled"].as_bool(), enabled["url"].clone()),
        (Some(true), Value::Null)
    );
    assert!(cancel_slot.lock().unwrap().is_some(), "runner started");
    ready_slot.lock().unwrap().as_ref().unwrap()("https://toggle.example.test".to_owned());
    let (_, live) = call(state.clone(), "GET", "/tunnel", Some(&token), "").await;
    assert_eq!(live["url"], "https://toggle.example.test");
    let saved: Value = serde_json::from_str(
        &std::fs::read_to_string(dir.path().join("push/remote-access.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(saved["enabled"], true);

    let (status, stopped) = call(
        state.clone(),
        "POST",
        "/tunnel",
        Some(&token),
        r#"{"enabled":false}"#,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        (stopped["enabled"].as_bool(), stopped["url"].clone()),
        (Some(false), Value::Null)
    );
    assert!(cancel_slot.lock().unwrap().as_ref().unwrap().is_cancelled());
    let saved: Value = serde_json::from_str(
        &std::fs::read_to_string(dir.path().join("push/remote-access.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(saved["enabled"], false);

    let (status, code_again) =
        call(state.clone(), "POST", "/tunnel/code", Some(&token), "{}").await;
    assert_eq!(status, StatusCode::OK);
    assert!(code_again["code"].as_str().is_some());
    for body in [
        "{}",
        r#"{"enabled":"yes"}"#,
        r#"{"enabled":true,"extra":1}"#,
    ] {
        let (status, _) = call(state.clone(), "POST", "/tunnel", Some(&token), body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    }
    forget_tunnel(dir.path());
}

#[tokio::test]
async fn tunnel_refuses_a_fixed_public_url_and_reads_saved_boot_choice() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("kou.config.json"),
        json!({ "gateway": { "push": { "publicUrl": "http://kou.local:8788" } } }).to_string(),
    )
    .unwrap();
    let state = Arc::new(base_state(Some(dir.path())));
    let (status, fixed) = call(state.clone(), "GET", "/tunnel", Some(TOKEN), "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        (
            fixed["available"].as_bool(),
            fixed["enabled"].as_bool(),
            fixed["url"].as_str()
        ),
        (Some(false), Some(false), Some("http://kou.local:8788"))
    );
    let (status, refused) = call(
        state.clone(),
        "POST",
        "/tunnel",
        Some(TOKEN),
        r#"{"enabled":true}"#,
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(refused["error"].as_str().unwrap().contains("public URL"));
    forget_tunnel(dir.path());

    let boot = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(boot.path().join("push")).unwrap();
    std::fs::write(
        boot.path().join("push/remote-access.json"),
        json!({ "enabled": true }).to_string(),
    )
    .unwrap();
    let runs = Arc::new(AtomicUsize::new(0));
    let runs_clone = runs.clone();
    install_tunnel_runner(
        boot.path(),
        8788,
        Arc::new(move |_dir, _port, cancel, _ready| {
            runs_clone.fetch_add(1, Ordering::SeqCst);
            Box::pin(async move { cancel.cancelled().await })
        }),
    );
    let state = Arc::new(base_state(Some(boot.path())));
    let (_, status) = call(state, "GET", "/tunnel", Some(TOKEN), "").await;
    assert_eq!(status["enabled"], true);
    assert_eq!(
        runs.load(Ordering::SeqCst),
        1,
        "saved choice boots the tunnel"
    );
    forget_tunnel(boot.path());
}
