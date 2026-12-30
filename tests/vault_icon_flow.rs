// Vault flows: site icons fetched from public addresses and sealed, and the tool's payment result.
use std::fs;
use std::sync::{Arc, Mutex};

use futures_util::future::BoxFuture;
use kou::tools::context::{PreApprovalRequest, PreApprover};
use kou::tools::{ApprovalAnswer, GateContext, Policy, PolicyOptions, Tool, VaultTool};
use kou::vault::crypto::ScryptParams;
use kou::vault::{
    SettledPayment, create_pin_with_params, icons_file, keep_icon, lock_vault, picture_of,
    site_icon_with_homes, unlock_vault_with_params,
};
use kou_protocol::PaymentResult;
use serde_json::{Value, json};
use tempfile::tempdir;

const PIN: &str = "123456";
const TEST_SCRYPT: ScryptParams = ScryptParams {
    n: 1_024,
    r: 8,
    p: 1,
};

fn http_response(status: &str, content_type: &str, extra: &str, body: &[u8]) -> Vec<u8> {
    let mut response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n{extra}\r\n",
        body.len()
    )
    .into_bytes();
    response.extend_from_slice(body);
    response
}

async fn serve_icons() -> std::net::SocketAddr {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let port = address.port();
            tokio::spawn(async move {
                use tokio::io::{AsyncReadExt, AsyncWriteExt};
                let mut buffer = vec![0u8; 4096];
                let Ok(read) = socket.read(&mut buffer).await else {
                    return;
                };
                let request = String::from_utf8_lossy(&buffer[..read]);
                let path = request
                    .lines()
                    .next()
                    .and_then(|line| line.split_whitespace().nth(1))
                    .unwrap_or("/");
                let response = match path {
                    "/pay" => http_response(
                        "200 OK",
                        "text/html",
                        "",
                        b"<link rel=\"icon\" href=\"/favicon.png\"><p>pay</p>",
                    ),
                    "/favicon.png" => http_response("200 OK", "image/png", "", b"synthetic"),
                    "/huge.png" => http_response("200 OK", "image/png", "", &vec![b'x'; 100_000]),
                    "/away.png" => http_response(
                        "302 Found",
                        "text/plain",
                        &format!("Location: http://localhost:{port}/favicon.png\r\n"),
                        b"",
                    ),
                    _ => http_response("404 Not Found", "text/plain", "", b"none"),
                };
                let _ = socket.write_all(&response).await;
            });
        }
    });
    address
}

#[tokio::test]
async fn site_icons_are_fetched_sealed_and_forgotten() {
    let address = serve_icons().await;
    let dir = tempdir().unwrap();
    let root = dir.path();
    create_pin_with_params(root, PIN, &TEST_SCRYPT).unwrap();
    let site = "127.0.0.1";
    let away = format!("http://{address}/away.png");
    assert!(site_icon_with_homes(root, site, &[away]).await.is_none());
    let home = format!("http://{address}/pay");
    let logo = site_icon_with_homes(root, site, std::slice::from_ref(&home))
        .await
        .expect("the icon on the page");
    assert!(logo.starts_with("data:image/png;base64,"));
    let stored = fs::read_to_string(icons_file(root)).unwrap();
    assert!(!stored.contains(site) && !stored.contains("image"));
    let direct = picture_of(&format!("http://{address}/favicon.png"), site).await;
    assert_eq!(direct.as_deref(), Some(logo.as_str()));
    assert_eq!(
        picture_of("data:image/png;base64,AA==", site)
            .await
            .as_deref(),
        Some("data:image/png;base64,AA==")
    );
    assert!(
        picture_of(&format!("http://{address}/huge.png"), site)
            .await
            .is_none()
    );
    assert!(
        picture_of("https://127.0.0.1/a.png", "localhost")
            .await
            .is_none()
    );
    assert!(
        picture_of("https://localtest.me/a.png", "localhost")
            .await
            .is_none()
    );

    lock_vault(root);
    unlock_vault_with_params(root, PIN, &TEST_SCRYPT).unwrap();
    let again = site_icon_with_homes(root, site, &[]).await;
    assert_eq!(
        again.as_deref(),
        Some(logo.as_str()),
        "the saved icon is read again"
    );
    keep_icon(root, site, None);
    lock_vault(root);
    unlock_vault_with_params(root, PIN, &TEST_SCRYPT).unwrap();
    assert!(site_icon_with_homes(root, site, &[]).await.is_none());
}

struct Allow;
impl PreApprover for Allow {
    fn ask<'a>(&'a self, _request: &'a PreApprovalRequest) -> BoxFuture<'a, ApprovalAnswer> {
        Box::pin(async { ApprovalAnswer::Once })
    }
}

#[tokio::test]
async fn vault_tool_marks_a_payment_once() {
    let dir = tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let recorded = seen.clone();
    let gate = GateContext::new(&root, Policy::new(PolicyOptions::default()))
        .with_approver(Arc::new(Allow))
        .with_settled_payment(Arc::new(move |payment, result, reason| {
            recorded
                .lock()
                .unwrap()
                .push((payment.to_owned(), result, reason.map(str::to_owned)));
            match payment {
                "p1" => SettledPayment::Marked,
                "p2" => SettledPayment::Already,
                _ => SettledPayment::Missing,
            }
        }));
    let tool = VaultTool::new(&root).with_gate(gate);
    let output = tool
        .run(json!({"action":"result","payment":"p1","result":"rejected","reason":" Not enough funds "}))
        .await
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&output.content).unwrap(),
        json!({"status":"marked"})
    );
    assert_eq!(
        seen.lock().unwrap().as_slice(),
        &[(
            "p1".to_owned(),
            PaymentResult::Rejected,
            Some("Not enough funds".to_owned())
        )]
    );
    let output = tool
        .run(json!({"action":"result","payment":"p2","result":"paid","reason":"ignored"}))
        .await
        .unwrap();
    let value: Value = serde_json::from_str(&output.content).unwrap();
    assert!(value["error"].as_str().unwrap().contains("already marked"));
    let output = tool
        .run(json!({"action":"result","payment":"p9","result":"paid"}))
        .await
        .unwrap();
    let value: Value = serde_json::from_str(&output.content).unwrap();
    assert!(value["error"].as_str().unwrap().contains("not in the chat"));
    assert!(
        tool.run(json!({"action":"result","payment":"p1"}))
            .await
            .is_err()
    );
}
