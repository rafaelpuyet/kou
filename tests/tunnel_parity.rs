//! Tunnel client end to end: provisioning, bridge attach, TLS routing and reconnection.
#![allow(deprecated)]
#[path = "tunnel_parity/support.rs"]
mod support;

use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::mpsc;
use tokio_rustls::TlsConnector;
use tokio_rustls::rustls::pki_types::ServerName;
use tokio_rustls::rustls::{ClientConfig, RootCertStore};

use kou::gateway::tunnel::{TunnelOptions, run_once};
use support::{
    FakeServer, RelayCmd, RelayEvent, TOKEN, TUNNEL_ID, csr_contains, expect_control, spawn_echo,
    start_fake,
};

const HOSTNAME: &str = "demo.example.test";
const CONN_ID: u32 = 7;

#[tokio::test]
async fn tunnel_provisions_identity_attaches_and_forwards_tls_by_sni() {
    let echo_port = spawn_echo().await;
    let mut server = start_fake(false, HOSTNAME).await;
    let dir = tempfile::tempdir().unwrap();
    let (ready_tx, mut ready_rx) = mpsc::unbounded_channel::<String>();
    let options = TunnelOptions::new(dir.path(), echo_port)
        .api_base(format!("http://{}", server.addr))
        .on_ready(Arc::new(move |url| {
            let _ = ready_tx.send(url);
        }));
    let run = tokio::spawn(async move { run_once(&options).await });

    let url = tokio::time::timeout(Duration::from_secs(20), ready_rx.recv())
        .await
        .expect("tunnel did not become ready")
        .unwrap();
    assert_eq!(url, format!("https://{HOSTNAME}"));

    let profile = dir.path().join("push/opentunnel/default");
    let metadata: Value =
        serde_json::from_str(&std::fs::read_to_string(profile.join("tunnel.json")).unwrap())
            .unwrap();
    assert_eq!(metadata["id"], TUNNEL_ID);
    assert_eq!(metadata["hostname"], HOSTNAME);
    assert_eq!(metadata["certificateExpiry"], "2035-01-01T00:00:00.000Z");
    assert_eq!(
        std::fs::read_to_string(profile.join("token")).unwrap(),
        format!("{TOKEN}\n")
    );
    let key_pem = std::fs::read_to_string(profile.join("private-key.pem")).unwrap();
    assert!(key_pem.contains("-----BEGIN PRIVATE KEY-----"));
    let cert_pem = std::fs::read_to_string(profile.join("certificate.pem")).unwrap();
    assert!(cert_pem.contains("-----BEGIN CERTIFICATE-----"));
    let chain_pem = std::fs::read_to_string(profile.join("chain.pem")).unwrap();
    assert!(chain_pem.contains("-----BEGIN CERTIFICATE-----"));
    assert!(
        !profile.join("pending.json").exists(),
        "pending metadata is cleared once saved"
    );
    let csr = server
        .state
        .csr
        .lock()
        .unwrap()
        .clone()
        .expect("CSR sent to the API");
    assert!(csr.starts_with("-----BEGIN CERTIFICATE REQUEST-----"));
    assert!(csr.contains("-----END CERTIFICATE REQUEST-----"));
    assert!(
        csr_contains(&csr, HOSTNAME),
        "CSR carries the hostname CN and SAN"
    );
    assert!(
        csr_contains(&csr, &format!("*.{HOSTNAME}")),
        "CSR carries the wildcard SAN"
    );

    let attach = expect_control(&mut server.events, "attach").await;
    assert_eq!(attach["token"], TOKEN);
    assert_eq!(attach["transport"], "ws");
    assert_eq!(attach["routes"], json!(["@"]));
    assert_eq!(attach["client"]["version"], "0.1.0");
    assert_eq!(attach["client"]["max_conns"], 256);

    let rejected = [
        (99, "other.example.net".to_owned()),
        (97, format!("bad_label.{HOSTNAME}")),
        (98, format!("api.{HOSTNAME}")),
    ];
    for (conn, sni) in rejected {
        server
            .cmds
            .send(RelayCmd::Text(json!({
                "type": "open", "conn": conn, "sni": sni, "peer": "192.0.2.1:5555", "alpn": "h2"
            })))
            .unwrap();
        let reset = expect_control(&mut server.events, "reset").await;
        assert_eq!(reset["conn"], conn, "{sni}");
        assert_eq!(reset["code"], "unknown_route", "{sni}");
    }

    let FakeServer {
        cmds,
        ca_pem,
        events,
        ..
    } = server;
    let (client_raw, test_raw) = tokio::io::duplex(64 * 1024);
    let pump_cmds = cmds.clone();
    let pump = tokio::spawn(async move {
        let mut events = events;
        let (mut raw_rd, mut raw_wr) = tokio::io::split(test_raw);
        let mut buffer = [0u8; 4096];
        loop {
            tokio::select! {
                read = raw_rd.read(&mut buffer) => match read {
                    Ok(0) | Err(_) => break,
                    Ok(read) => {
                        if pump_cmds
                            .send(RelayCmd::Data { conn: CONN_ID, payload: buffer[..read].to_vec() })
                            .is_err()
                        {
                            break;
                        }
                    }
                },
                event = events.recv() => match event {
                    Some(RelayEvent::Data { conn, payload }) if conn == CONN_ID => {
                        if raw_wr.write_all(&payload).await.is_err() {
                            break;
                        }
                    }
                    Some(_) => {}
                    None => break,
                }
            }
        }
    });

    cmds.send(RelayCmd::Text(json!({
        "type": "open", "conn": CONN_ID, "sni": HOSTNAME, "peer": "192.0.2.2:443", "alpn": "http/1.1"
    })))
    .unwrap();

    let mut roots = RootCertStore::empty();
    let mut ca_reader = ca_pem.as_bytes();
    for cert in rustls_pemfile::certs(&mut ca_reader) {
        roots.add(cert.unwrap()).unwrap();
    }
    let provider = Arc::new(tokio_rustls::rustls::crypto::ring::default_provider());
    let config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth();
    let connector = TlsConnector::from(Arc::new(config));
    let server_name = ServerName::try_from(HOSTNAME.to_owned()).unwrap();
    let mut tls = tokio::time::timeout(
        Duration::from_secs(10),
        connector.connect(server_name, client_raw),
    )
    .await
    .expect("TLS handshake timed out")
    .expect("TLS handshake failed through the tunnel");
    let payload = b"ping through the tunnel";
    tls.write_all(payload).await.unwrap();
    let mut echoed = vec![0u8; payload.len()];
    tokio::time::timeout(Duration::from_secs(10), tls.read_exact(&mut echoed))
        .await
        .expect("echo timed out")
        .expect("echo failed");
    assert_eq!(echoed, payload);
    let _ = tls.shutdown().await;

    assert!(profile.join("tunnel.json").is_file());
    run.abort();
    pump.abort();
    let _ = run.await;
}

#[tokio::test]
async fn tunnel_reconnects_after_the_bridge_drops_and_reattaches() {
    let echo_port = spawn_echo().await;
    let mut server = start_fake(true, "reconnect.example.test").await;
    let dir = tempfile::tempdir().unwrap();
    let options =
        TunnelOptions::new(dir.path(), echo_port).api_base(format!("http://{}", server.addr));
    let run = tokio::spawn(async move { run_once(&options).await });

    let first = expect_control(&mut server.events, "attach").await;
    assert_eq!(first["type"], "attach");
    let second = expect_control(&mut server.events, "attach").await;
    assert_eq!(second["type"], "attach");
    assert_eq!(second["routes"], json!(["@"]));
    assert_eq!(server.state.connections.load(Ordering::SeqCst), 2);
    assert!(
        dir.path()
            .join("push/opentunnel/default/tunnel.json")
            .is_file()
    );

    run.abort();
    let _ = run.await;
}

#[tokio::test]
async fn tunnel_routes_subdomains_and_writes_proxy_protocol_v1_to_the_target() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let target_port = listener.local_addr().unwrap().port();
    let (preamble_tx, preamble_rx) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut preamble = Vec::new();
        let mut byte = [0u8; 1];
        while socket.read_exact(&mut byte).await.is_ok() {
            preamble.push(byte[0]);
            if preamble.ends_with(b"\n") {
                break;
            }
        }
        let _ = preamble_tx.send(preamble);
        let mut buffer = [0u8; 4096];
        loop {
            match socket.read(&mut buffer).await {
                Ok(0) | Err(_) => break,
                Ok(read) => {
                    if socket.write_all(&buffer[..read]).await.is_err() {
                        break;
                    }
                }
            }
        }
    });
    let mut server = start_fake(false, "route.example.test").await;
    let dir = tempfile::tempdir().unwrap();
    let options = TunnelOptions::new(dir.path(), 1)
        .api_base(format!("http://{}", server.addr))
        .route("api", &format!("127.0.0.1:{target_port}"), Some("v1"))
        .unwrap();
    let run = tokio::spawn(async move { run_once(&options).await });

    let attach = expect_control(&mut server.events, "attach").await;
    assert_eq!(attach["routes"], json!(["@", "api"]));

    let FakeServer {
        cmds,
        ca_pem,
        events,
        ..
    } = server;
    let (client_raw, test_raw) = tokio::io::duplex(64 * 1024);
    let pump_cmds = cmds.clone();
    let pump = tokio::spawn(async move {
        let mut events = events;
        let (mut raw_rd, mut raw_wr) = tokio::io::split(test_raw);
        let mut buffer = [0u8; 4096];
        loop {
            tokio::select! {
                read = raw_rd.read(&mut buffer) => match read {
                    Ok(0) | Err(_) => break,
                    Ok(read) => {
                        if pump_cmds
                            .send(RelayCmd::Data { conn: 11, payload: buffer[..read].to_vec() })
                            .is_err()
                        {
                            break;
                        }
                    }
                },
                event = events.recv() => match event {
                    Some(RelayEvent::Data { conn: 11, payload }) => {
                        if raw_wr.write_all(&payload).await.is_err() {
                            break;
                        }
                    }
                    Some(_) => {}
                    None => break,
                }
            }
        }
    });

    cmds.send(RelayCmd::Text(json!({
        "type": "open",
        "conn": 11,
        "sni": "api.route.example.test",
        "peer": "198.51.100.7:4321",
        "alpn": "http/1.1"
    })))
    .unwrap();

    let mut roots = RootCertStore::empty();
    let mut ca_reader = ca_pem.as_bytes();
    for cert in rustls_pemfile::certs(&mut ca_reader) {
        roots.add(cert.unwrap()).unwrap();
    }
    let provider = Arc::new(tokio_rustls::rustls::crypto::ring::default_provider());
    let config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth();
    let connector = TlsConnector::from(Arc::new(config));
    let server_name = ServerName::try_from("api.route.example.test".to_owned()).unwrap();
    let mut tls = tokio::time::timeout(
        Duration::from_secs(10),
        connector.connect(server_name, client_raw),
    )
    .await
    .expect("TLS handshake timed out")
    .expect("TLS handshake failed through the routed subdomain");
    tls.write_all(b"routed").await.unwrap();
    let mut echoed = [0u8; 6];
    tokio::time::timeout(Duration::from_secs(10), tls.read_exact(&mut echoed))
        .await
        .expect("echo timed out")
        .expect("echo failed");
    assert_eq!(&echoed, b"routed");
    let preamble = tokio::time::timeout(Duration::from_secs(10), preamble_rx)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        String::from_utf8(preamble).unwrap(),
        "PROXY TCP4 198.51.100.7 0.0.0.0 4321 443\r\n"
    );
    let _ = tls.shutdown().await;

    run.abort();
    pump.abort();
    let _ = run.await;
}
