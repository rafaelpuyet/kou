// Gateway parity: live MCP inventory, device policy and the route/auth table.
#[path = "gateway_parity_support.rs"]
mod support;

use std::sync::Arc;

use axum::http::StatusCode;
use kou::gateway::devices::{DeviceStore, StoreTokens, now_ms};
use kou::gateway::{PushDevices, PushPairing};
use kou::mcp::{McpManager, McpServerConfig, McpTransport, Transport, TransportFactory};
use serde_json::{Value, json};

use support::{ADMIN, FakeMcpTransport, TOKEN, base_state, call, raw};

#[tokio::test]
async fn mcp_lists_live_inventory_and_reloads_when_a_manager_is_attached() {
    let dir = tempfile::tempdir().unwrap();
    let factory: TransportFactory = Arc::new(|_config: &McpServerConfig| {
        Ok(Box::new(FakeMcpTransport::new()) as Box<dyn Transport>)
    });
    let manager = Arc::new(tokio::sync::RwLock::new(McpManager::with_factory(factory)));
    manager
        .write()
        .await
        .add_server(McpServerConfig {
            name: "local".to_owned(),
            transport: McpTransport::Stdio,
            command: Some("fake".to_owned()),
            args: None,
            env: None,
            cwd: None,
            url: None,
            headers: None,
        })
        .await
        .unwrap();
    std::fs::write(
        dir.path().join("mcp.json"),
        json!({ "mcpServers": { "local": { "command": "fake", "env": { "TOKEN": "secret" } } } })
            .to_string(),
    )
    .unwrap();
    kou::gateway::mcp_live::install_mcp_manager(dir.path(), manager);
    let state = Arc::new(base_state(Some(dir.path())));

    let (status, _) = call(state.clone(), "GET", "/mcp", None, "").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, listed) = call(state.clone(), "GET", "/mcp", Some(TOKEN), "").await;
    assert_eq!(status, StatusCode::OK);
    assert!(!listed.to_string().contains("secret"));
    let local = listed["servers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|server| server["name"] == "local")
        .unwrap();
    assert_eq!(local["active"], true);
    assert_eq!(local["tools"], json!(["search"]));
    assert_eq!(local["hasEnv"], true);

    let (status, inventory) = call(state.clone(), "GET", "/inventory", Some(TOKEN), "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(inventory["plugins"], json!([]));
    assert_eq!(inventory["loading"], false);
    assert_eq!(inventory["mcp"][0]["name"], "local");
    assert_eq!(inventory["mcp"][0]["active"], true);
    assert_eq!(inventory["mcp"][0]["tools"], json!(["search"]));
    let (status, _) = call(state.clone(), "GET", "/inventory", None, "").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, reloaded) = call(state.clone(), "POST", "/mcp/reload", Some(TOKEN), "{}").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(reloaded["servers"][0]["active"], true);
    kou::gateway::mcp_live::forget_mcp_manager(dir.path());
}

#[tokio::test]
async fn devices_pairing_and_instance_name_follow_the_device_contract() {
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(DeviceStore::in_memory().unwrap());
    let now = now_ms();
    let code = store.new_pair_code(now).unwrap();
    let kou::gateway::PairOutcome::Paired(first) =
        store.redeem(&code, "Phone", None, now, 5).unwrap()
    else {
        panic!("expected pairing");
    };
    let code = store.new_pair_code(now).unwrap();
    let kou::gateway::PairOutcome::Paired(second) =
        store.redeem(&code, "Tablet", None, now, 5).unwrap()
    else {
        panic!("expected pairing");
    };
    let mut state = base_state(Some(dir.path()));
    state.devices = Arc::new(StoreTokens(store.clone()));
    state.pairing = Some(Arc::new(PushPairing::new(
        store.clone(),
        "instance-1",
        "key",
    )));
    state.device_admin = Some(Arc::new(PushDevices::new(store.clone())));
    let state = Arc::new(state);

    let (status, listed) = call(state.clone(), "GET", "/devices", Some(&first.token), "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(listed["devices"].as_array().unwrap().len(), 2);
    assert_eq!(listed["selfId"], first.device.id);
    let (status, _, _) = raw(
        state.clone(),
        "GET",
        "/devices",
        None,
        Some(("x-kou-host-token", ADMIN)),
        "",
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let (status, denied) = call(
        state.clone(),
        "POST",
        "/devices/revoke",
        Some(&first.token),
        &json!({ "id": second.device.id }).to_string(),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(
        denied["error"],
        "Only the server host can revoke another device"
    );
    let (status, _, missing) = raw(
        state.clone(),
        "POST",
        "/devices/revoke",
        None,
        Some(("x-kou-host-token", ADMIN)),
        "{}",
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let missing_body: Value = serde_json::from_slice(&missing).unwrap();
    assert_eq!(missing_body["error"], "missing device id");
    let (_, _, revoked) = raw(
        state.clone(),
        "POST",
        "/devices/revoke",
        None,
        Some(("x-kou-host-token", ADMIN)),
        &json!({ "id": second.device.id }).to_string(),
    )
    .await;
    assert_eq!(revoked.as_slice(), b"{\"ok\":true}");
    let (status, _, again) = raw(
        state.clone(),
        "POST",
        "/devices/revoke",
        None,
        Some(("x-kou-host-token", ADMIN)),
        &json!({ "id": second.device.id }).to_string(),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(again.as_slice(), b"{\"ok\":false}");
    let (status, self_revoked) = call(
        state.clone(),
        "POST",
        "/devices/revoke",
        Some(&first.token),
        "{}",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(self_revoked, json!({ "ok": true }));
    let (status, _) = call(state.clone(), "GET", "/devices", Some(&first.token), "").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let (status, _) = call(
        state.clone(),
        "POST",
        "/pair",
        None,
        r#"{"code":"ZZZZZZZZ","name":"Phone"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let code = store.new_pair_code(now).unwrap();
    let (status, headers, bytes) = raw(
        state.clone(),
        "POST",
        "/pair",
        None,
        None,
        &json!({ "code": code, "name": "Pixel" }).to_string(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers["cache-control"], "no-store");
    let paired: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(paired["name"], "Home");
    assert!(paired["server"].is_null());
    assert_eq!(paired["device"]["name"], "Pixel");

    let (status, _) = call(
        state.clone(),
        "POST",
        "/instance/name",
        Some(&first.token),
        r#"{"name":"  New Home  "}"#,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "token was revoked");
    let live_token = paired["token"].as_str().unwrap().to_owned();
    let (status, renamed) = call(
        state.clone(),
        "POST",
        "/instance/name",
        Some(&live_token),
        r#"{"name":"  New Home  "}"#,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(renamed, json!({ "name": "New Home" }));
    assert_eq!(
        std::fs::read_to_string(dir.path().join("push/instance-name.txt")).unwrap(),
        "New Home"
    );
    for bad in [r#"{"name":"   "}"#, r#"{"name":"line\nbreak"}"#] {
        let (status, error) = call(
            state.clone(),
            "POST",
            "/instance/name",
            Some(&live_token),
            bad,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(error["error"], "Enter a name between 1 and 60 characters.");
    }
    let code = store.new_pair_code(now).unwrap();
    let (_, pair_again) = call(
        state.clone(),
        "POST",
        "/pair",
        None,
        &json!({ "code": code, "name": "Pixel" }).to_string(),
    )
    .await;
    assert_eq!(pair_again["name"], "New Home");
    kou::gateway::server::clear_instance_name(dir.path());
}

#[tokio::test]
async fn route_table_keeps_public_routes_and_method_errors_like_the_deployed_api() {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(base_state(Some(dir.path())));

    let (status, headers, bytes) = raw(state.clone(), "GET", "/health", None, None, "").await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        headers["content-type"]
            .to_str()
            .unwrap()
            .starts_with("application/json")
    );
    let health: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(
        health,
        json!({
            "ok": true,
            "version": "0.21.0",
            "minAndroidVersionCode": 1055,
            "instanceId": "instance-1",
        })
    );

    let (status, _) = call(state.clone(), "DELETE", "/health", None, "").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, wrong) = call(state.clone(), "DELETE", "/health", Some(TOKEN), "").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(wrong, json!({ "error": "not found" }));
    let (status, _) = call(state.clone(), "POST", "/models", Some(TOKEN), "{}").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = call(state.clone(), "GET", "/nothing", Some(TOKEN), "").await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let keyed = raw(
        state.clone(),
        "PUT",
        "/providers/keyed",
        Some(TOKEN),
        None,
        r#"{"provider":"custom","baseURL":"https://api.example.test/v1","apiKey":"k"}"#,
    )
    .await;
    assert_eq!(keyed.0, StatusCode::FORBIDDEN);
    for (method, uri) in [
        ("GET", "/mcp"),
        ("GET", "/inventory"),
        ("GET", "/usage"),
        ("GET", "/models"),
        ("GET", "/tunnel"),
        ("POST", "/update"),
        ("POST", "/devices/revoke"),
        ("POST", "/answer"),
        ("GET", "/history"),
        ("GET", "/pending"),
        ("POST", "/message"),
        ("GET", "/sessions"),
        ("GET", "/settings"),
        ("GET", "/permissions"),
        ("GET", "/model-profiles"),
        ("GET", "/decision-model"),
        ("GET", "/view/media"),
    ] {
        let (status, body) = call(state.clone(), method, uri, None, "").await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{method} {uri}");
        assert_eq!(body["error"], "unauthorized", "{method} {uri}");
    }
    let (status, _) = call(
        state.clone(),
        "POST",
        "/pair",
        None,
        r#"{"code":"ZZZZZZZZ"}"#,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "pairing is public before auth"
    );
    let (status, _) = call(
        state.clone(),
        "POST",
        "/integrations/google/callback",
        None,
        "",
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "callback is GET only");
}
