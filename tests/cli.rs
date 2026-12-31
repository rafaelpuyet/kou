// CLI: administrative commands read the live pairing code and gateway settings, send host
// administration and update commands to the local server, and keep MCP configuration on disk.
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

use kou::cli::{CliOutcome, run};
use kou::gateway::devices::{DeviceStore, MAX_DEVICES, PairOutcome, now_ms};
use kou::storage::open_db;
use serde_json::{Value, json};
use tempfile::TempDir;

fn args(items: &[&str]) -> Vec<String> {
    items.iter().map(|item| (*item).to_owned()).collect()
}

fn data_dir(cwd: &Path) -> PathBuf {
    cwd.join("data")
}

fn write_config(dir: &Path, push: Value) {
    let config = json!({ "gateway": { "push": push } });
    fs::write(dir.join("kou.config.json"), config.to_string()).unwrap();
}

fn write_token(dir: &Path, token: &str) {
    let push = data_dir(dir).join("push");
    fs::create_dir_all(&push).unwrap();
    fs::write(push.join("host-admin.token"), format!("{token}\n")).unwrap();
}

fn unused_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.local_addr().unwrap().port()
}

struct RecordedRequest {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    body: String,
}

impl RecordedRequest {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }
}

fn spawn_server(status: u16, body: &str) -> (u16, thread::JoinHandle<RecordedRequest>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    listener.set_nonblocking(true).unwrap();
    let body = body.to_owned();
    let handle = thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(5);
        let (mut stream, _) = loop {
            match listener.accept() {
                Ok(accepted) => break accepted,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    assert!(
                        Instant::now() < deadline,
                        "CLI never reached the test server"
                    );
                    thread::sleep(Duration::from_millis(5));
                }
                Err(error) => panic!("accept failed: {error}"),
            }
        };
        stream.set_nonblocking(false).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let request = read_request(&mut stream);
        let reason = match status {
            200 => "OK",
            202 => "Accepted",
            403 => "Forbidden",
            404 => "Not Found",
            409 => "Conflict",
            _ => "Error",
        };
        let response = format!(
            "HTTP/1.1 {status} {reason}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
            body.len()
        );
        stream.write_all(response.as_bytes()).unwrap();
        stream.flush().unwrap();
        request
    });
    (port, handle)
}

fn read_request(stream: &mut TcpStream) -> RecordedRequest {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 2048];
    let header_end = loop {
        let read = stream.read(&mut chunk).unwrap();
        assert!(read > 0, "connection closed before headers");
        buffer.extend_from_slice(&chunk[..read]);
        if let Some(index) = buffer.windows(4).position(|window| window == b"\r\n\r\n") {
            break index + 4;
        }
    };
    let head = String::from_utf8_lossy(&buffer[..header_end]).into_owned();
    let mut lines = head.split("\r\n");
    let mut start = lines.next().unwrap().split_whitespace();
    let method = start.next().unwrap().to_owned();
    let path = start.next().unwrap().to_owned();
    let mut headers = Vec::new();
    let mut length = 0usize;
    for line in lines {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        let name = name.trim().to_ascii_lowercase();
        let value = value.trim().to_owned();
        if name == "content-length" {
            length = value.parse().unwrap_or(0);
        }
        headers.push((name, value));
    }
    while buffer.len() < header_end + length {
        let read = stream.read(&mut chunk).unwrap();
        assert!(read > 0, "connection closed before body");
        buffer.extend_from_slice(&chunk[..read]);
    }
    let body = String::from_utf8_lossy(&buffer[header_end..header_end + length]).into_owned();
    RecordedRequest {
        method,
        path,
        headers,
        body,
    }
}

#[test]
fn help_lists_commands_and_mcp_manifest_persists_without_printing_secrets() {
    let dir = TempDir::new().unwrap();
    let help = run(&args(&["--help"]), dir.path()).unwrap();
    let text = help.text().unwrap();
    for expected in [
        "kou serve",
        "kou pair",
        "kou update [--check]",
        "kou devices revoke <id>",
        "kou mcp list",
        "kou mcp add <name>",
        "kou mcp restart",
    ] {
        assert!(text.contains(expected), "missing {expected} in help");
    }
    assert_eq!(
        run(&args(&["serve"]), dir.path()).unwrap(),
        CliOutcome::Serve
    );
    let unknown = run(&args(&["bogus"]), dir.path()).unwrap_err();
    assert!(unknown.to_string().contains("unknown command: bogus"));

    assert_eq!(
        run(&args(&["mcp", "list"]), dir.path())
            .unwrap()
            .text()
            .unwrap(),
        "No MCP servers configured."
    );
    let added = run(
        &args(&[
            "mcp",
            "add",
            "local",
            "--command",
            "node",
            "--args",
            "server.js --port 1",
            "--env",
            "API_TOKEN=secret-value",
        ]),
        dir.path(),
    )
    .unwrap();
    let added_text = added.text().unwrap();
    assert!(added_text.contains("Server \"local\" saved."));
    assert!(!added_text.contains("secret-value"));
    let manifest: Value =
        serde_json::from_str(&fs::read_to_string(data_dir(dir.path()).join("mcp.json")).unwrap())
            .unwrap();
    assert_eq!(
        manifest["mcpServers"]["local"],
        json!({"command": "node", "args": ["server.js", "--port", "1"], "env": {"API_TOKEN": "secret-value"}})
    );
    let remote = run(
        &args(&[
            "mcp",
            "add",
            "remote",
            "--url",
            "https://mcp.example.com/sse",
        ]),
        dir.path(),
    )
    .unwrap();
    assert!(remote.text().unwrap().contains("Server \"remote\" saved."));
    let listed = run(&args(&["mcp", "list"]), dir.path()).unwrap();
    let listed = listed.text().unwrap();
    assert!(listed.contains("local — stdio: node server.js --port 1"));
    assert!(listed.contains("remote — http: https://mcp.example.com/sse"));
    assert!(!listed.contains("secret-value"));
    let removed = run(&args(&["mcp", "remove", "local"]), dir.path()).unwrap();
    assert!(
        removed
            .text()
            .unwrap()
            .contains("Server \"local\" removed.")
    );
    let listed = run(&args(&["mcp", "list"]), dir.path()).unwrap();
    assert!(!listed.text().unwrap().contains("local"));
    let missing = run(&args(&["mcp", "remove", "missing"]), dir.path()).unwrap();
    assert_eq!(
        missing.text().unwrap(),
        "Server \"missing\" does not exist."
    );
    let restarted = run(&args(&["mcp", "restart"]), dir.path()).unwrap();
    assert_eq!(restarted.text().unwrap(), "MCP is reloading.");
    assert!(data_dir(dir.path()).join("mcp.reload").is_file());
}

#[test]
fn pair_requires_a_live_code_and_prints_qr_or_hints() {
    let dir = TempDir::new().unwrap();
    let missing = run(&args(&["pair"]), dir.path()).unwrap_err();
    let no_code = "No current pairing code: the server is not running or its code expired. Start kou and run `kou pair` again.";
    assert_eq!(missing.to_string(), no_code);
    let store = DeviceStore::open(open_db(&data_dir(dir.path())).unwrap());
    assert!(store.current_code(now_ms()).unwrap().is_none());

    let now = now_ms();
    store.new_pair_code(now).unwrap();
    let current = store.current_code(now).unwrap().expect("live code");
    let (code, expires_at) = (current.code, current.expires_at);
    drop(store);
    let expires = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(expires_at)
        .unwrap()
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);

    let expired_dir = TempDir::new().unwrap();
    {
        let store = DeviceStore::open(open_db(&data_dir(expired_dir.path())).unwrap());
        store.new_pair_code(now - 20 * 60 * 1000).unwrap();
    }
    let expired = run(&args(&["pair"]), expired_dir.path()).unwrap_err();
    assert_eq!(expired.to_string(), no_code);

    write_config(
        dir.path(),
        json!({ "publicUrl": "https://kou.example.test/" }),
    );
    let configured = run(&args(&["pair"]), dir.path()).unwrap();
    let text = configured.text().unwrap();
    let target = format!("https://kou.example.test/pair?code={code}");
    let qr_at = text.find('\u{1b}').expect("qr starts with ANSI colors");
    assert!(text.contains('\u{2588}'), "qr uses block glyphs");
    assert!(text.contains(&format!(
        "Pair phone (one use, 10 minutes): {target}\nCode: {code}\nExpires: {expires}"
    )));
    assert!(qr_at < text.find("Pair phone").unwrap(), "qr comes first");

    fs::write(dir.path().join("kou.config.json"), "{}").unwrap();
    let tunnel_dir = data_dir(dir.path()).join("push/opentunnel/default");
    fs::create_dir_all(&tunnel_dir).unwrap();
    fs::write(
        tunnel_dir.join("tunnel.json"),
        r#"{"hostname":"tunnel.example.test"}"#,
    )
    .unwrap();
    let tunneled = run(&args(&["pair"]), dir.path()).unwrap();
    assert!(
        tunneled
            .text()
            .unwrap()
            .contains(&format!("https://tunnel.example.test/pair?code={code}"))
    );
    fs::write(
        tunnel_dir.join("tunnel.json"),
        r#"{"url":"https://tunnel.example.test///"}"#,
    )
    .unwrap();
    let tunneled = run(&args(&["pair"]), dir.path()).unwrap();
    assert!(
        tunneled
            .text()
            .unwrap()
            .contains(&format!("https://tunnel.example.test/pair?code={code}"))
    );

    fs::remove_file(tunnel_dir.join("tunnel.json")).unwrap();
    let plain = run(&args(&["pair"]), dir.path()).unwrap();
    assert_eq!(
        plain.text().unwrap(),
        format!(
            "Pair phone (one use, 10 minutes): enter your server address and code {code}.\nCode: {code}\nExpires: {expires}\nNo public URL configured: set gateway.push.publicUrl or enable gateway.push.openTunnel, or use the server address with the code above."
        )
    );
    write_config(dir.path(), json!({ "openTunnel": true }));
    let preparing = run(&args(&["pair"]), dir.path()).unwrap();
    let text = preparing.text().unwrap();
    assert!(text.ends_with("The tunnel is enabled but its public URL is not ready yet. Wait a moment and run `kou pair` again, or check the server log or Settings (Remote) for the address."));
    assert!(!text.contains('\u{1b}'));

    let remote = data_dir(dir.path()).join("push/remote-access.json");
    fs::write(&remote, r#"{"enabled":false}"#).unwrap();
    let disabled = run(&args(&["pair"]), dir.path()).unwrap();
    assert!(
        disabled
            .text()
            .unwrap()
            .contains("No public URL configured:")
    );
    write_config(dir.path(), json!({}));
    fs::write(&remote, r#"{"enabled":true}"#).unwrap();
    let saved = run(&args(&["pair"]), dir.path()).unwrap();
    assert!(
        saved
            .text()
            .unwrap()
            .contains("The tunnel is enabled but its public URL is not ready yet.")
    );
}

#[test]
fn devices_list_reads_store_and_revoke_goes_through_local_host_token() {
    let dir = TempDir::new().unwrap();
    let store = DeviceStore::open(open_db(&data_dir(dir.path())).unwrap());
    let now = now_ms();
    let code = store.new_pair_code(now).unwrap();
    let paired = match store
        .redeem(&code, "Phone", None, now, MAX_DEVICES)
        .unwrap()
    {
        PairOutcome::Paired(paired) => paired,
        other => panic!("unexpected pairing outcome: {other:?}"),
    };
    let id = paired.device.id.clone();
    drop(store);

    let listed = run(&args(&["devices", "list"]), dir.path()).unwrap();
    let listed = listed.text().unwrap();
    assert!(listed.contains(&id) && listed.contains("Phone") && listed.contains("active"));
    assert!(listed.contains("lastSeen=never"));

    let empty = TempDir::new().unwrap();
    let no_token = run(&args(&["devices", "revoke", "missing"]), empty.path()).unwrap_err();
    assert_eq!(
        no_token.to_string(),
        "The local server is not running (no host admin token). Start kou and try again."
    );
    let usage = run(&args(&["devices", "revoke"]), empty.path()).unwrap_err();
    assert_eq!(usage.to_string(), "usage: kou devices revoke <id>");

    write_token(dir.path(), "host-secret");
    let (port, server) = spawn_server(200, r#"{"ok":true}"#);
    write_config(dir.path(), json!({ "port": port }));
    let revoked = run(&args(&["devices", "revoke", &id]), dir.path()).unwrap();
    assert_eq!(revoked.text().unwrap(), format!("Device {id} revoked."));
    let request = server.join().unwrap();
    assert_eq!(
        (request.method.as_str(), request.path.as_str()),
        ("POST", "/devices/revoke")
    );
    assert_eq!(request.header("x-kou-host-token"), Some("host-secret"));
    assert_eq!(request.header("content-type"), Some("application/json"));
    assert_eq!(
        serde_json::from_str::<Value>(&request.body).unwrap(),
        json!({ "id": id })
    );

    let (port, server) = spawn_server(
        403,
        r#"{"error":"Only the server host can revoke another device"}"#,
    );
    write_config(dir.path(), json!({ "port": port }));
    let rejected = run(&args(&["devices", "revoke", &id]), dir.path()).unwrap_err();
    assert_eq!(
        rejected.to_string(),
        "Only the server host can revoke another device"
    );
    server.join().unwrap();

    let (port, server) = spawn_server(404, r#"{"ok":false}"#);
    write_config(dir.path(), json!({ "port": port }));
    let missing = run(&args(&["devices", "revoke", "missing"]), dir.path()).unwrap_err();
    assert_eq!(missing.to_string(), "Could not revoke device (status 404).");
    server.join().unwrap();

    let port = unused_port();
    write_config(dir.path(), json!({ "port": port }));
    let unreachable = run(&args(&["devices", "revoke", &id]), dir.path())
        .unwrap_err()
        .to_string();
    assert!(unreachable.starts_with(&format!(
        "Could not reach the local server at 127.0.0.1:{port}:"
    )));
}

#[test]
fn update_calls_the_local_server_and_reports_status_or_errors() {
    let dir = TempDir::new().unwrap();
    write_token(dir.path(), "host-secret");

    let (port, server) = spawn_server(200, r#"{"state":"idle","available":false}"#);
    write_config(dir.path(), json!({ "port": port }));
    let checked = run(&args(&["update", "--check"]), dir.path()).unwrap();
    let expected =
        serde_json::to_string_pretty(&json!({"state":"idle","available":false})).unwrap();
    assert_eq!(checked.text().unwrap(), expected);
    let request = server.join().unwrap();
    assert_eq!(
        (request.method.as_str(), request.path.as_str()),
        ("GET", "/update?refresh=1")
    );
    assert_eq!(request.header("x-kou-host-token"), Some("host-secret"));
    assert_eq!(request.header("content-type"), Some("application/json"));
    assert!(request.body.is_empty());

    let (port, server) = spawn_server(202, r#"{"state":"downloading"}"#);
    write_config(dir.path(), json!({ "port": port }));
    let applied = run(&args(&["update"]), dir.path()).unwrap();
    assert!(
        applied
            .text()
            .unwrap()
            .contains("\"state\": \"downloading\"")
    );
    let request = server.join().unwrap();
    assert_eq!(
        (request.method.as_str(), request.path.as_str()),
        ("POST", "/update")
    );
    assert_eq!(request.header("x-kou-host-token"), Some("host-secret"));
    assert_eq!(
        serde_json::from_str::<Value>(&request.body).unwrap(),
        json!({})
    );

    let (port, server) = spawn_server(409, r#"{"error":"update already in progress"}"#);
    write_config(dir.path(), json!({ "port": port }));
    let failed = run(&args(&["update"]), dir.path()).unwrap_err();
    assert_eq!(failed.to_string(), "update already in progress");
    server.join().unwrap();

    let (port, server) = spawn_server(500, "not json");
    write_config(dir.path(), json!({ "port": port }));
    let failed = run(&args(&["update", "--check"]), dir.path()).unwrap_err();
    assert_eq!(failed.to_string(), "Update failed (status 500).");
    server.join().unwrap();

    let usage = run(&args(&["update", "--bogus"]), dir.path()).unwrap();
    assert!(usage.text().unwrap().contains("kou update [--check]"));
    let empty = TempDir::new().unwrap();
    let no_token = run(&args(&["update"]), empty.path()).unwrap_err();
    assert_eq!(
        no_token.to_string(),
        "The local server is not running (no host admin token). Start kou and try again."
    );
    let port = unused_port();
    write_config(dir.path(), json!({ "port": port }));
    let unreachable = run(&args(&["update", "--check"]), dir.path())
        .unwrap_err()
        .to_string();
    assert!(unreachable.starts_with(&format!(
        "Could not reach the local server at 127.0.0.1:{port}:"
    )));
}
