// MCP flows: manifest config and edits, access rules, JSON-RPC over fake and real stdio
// transports, timeouts and errors, and tool execution through the registry and policy.
use std::collections::{BTreeMap, VecDeque};
use std::fs;
use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use bytes::Bytes;
use futures_util::future::BoxFuture;
use kou::mcp::{
    McpAccessLookup, McpClient, McpDispatchTool, McpError, McpInventoryItem, McpManager,
    McpManifestError, McpServerConfig, McpTool, McpToolRule, McpTransport, StdioTransport,
    Transport, TransportFactory, list_mcp_servers, mark_mcp_reload, mcp_file_configs,
    mcp_server_configs, merge_mcp_configs, policy_access, read_mcp_access, remove_mcp_server,
    set_mcp_server_access, upsert_mcp_server,
};
use kou::tools::{
    ActionRule, PermissionMode, Policy, PolicyOptions, Tool, ToolError, ToolRegistry,
};
use serde_json::{Value, json};
use tempfile::TempDir;

#[derive(Clone)]
enum FakeReply {
    Message(Value),
    None,
    Hang,
}

type Handler = Arc<dyn Fn(&Value) -> FakeReply + Send + Sync>;

struct FakeTransport {
    handler: Handler,
    sent: Arc<Mutex<Vec<Value>>>,
    incoming: VecDeque<FakeReply>,
}

impl Transport for FakeTransport {
    fn send<'a>(&'a mut self, message: Value) -> BoxFuture<'a, Result<(), McpError>> {
        Box::pin(async move {
            self.sent.lock().unwrap().push(message.clone());
            let reply = (self.handler)(&message);
            if !matches!(reply, FakeReply::None) {
                self.incoming.push_back(reply);
            }
            Ok(())
        })
    }
    fn recv<'a>(&'a mut self) -> BoxFuture<'a, Result<Value, McpError>> {
        Box::pin(async move {
            match self.incoming.pop_front() {
                Some(FakeReply::Message(value)) => Ok(value),
                Some(FakeReply::Hang) | None => std::future::pending().await,
                Some(FakeReply::None) => unreachable!(),
            }
        })
    }
    fn close<'a>(&'a mut self) -> BoxFuture<'a, Result<(), McpError>> {
        Box::pin(async { Ok(()) })
    }
}

enum CallOutcome {
    Result(Value),
    Error(i64, String),
    Hang,
}

fn fake_server(
    tools: Value,
    call: impl Fn(&Value) -> CallOutcome + Send + Sync + 'static,
) -> Handler {
    Arc::new(move |message: &Value| {
        let Some(id) = message.get("id").cloned() else {
            return FakeReply::None;
        };
        let reply = match message.get("method").and_then(Value::as_str).unwrap_or("") {
            "initialize" => {
                json!({"protocolVersion": "2025-06-18", "capabilities": {}, "serverInfo": {"name": "fake", "version": "1"}})
            }
            "tools/list" => json!({"tools": tools}),
            "tools/call" => match call(message) {
                CallOutcome::Result(result) => {
                    return FakeReply::Message(
                        json!({"jsonrpc": "2.0", "id": id, "result": result}),
                    );
                }
                CallOutcome::Error(code, text) => {
                    return FakeReply::Message(
                        json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": text}}),
                    );
                }
                CallOutcome::Hang => return FakeReply::Hang,
            },
            _ => {
                return FakeReply::Message(
                    json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32601, "message": "method not found"}}),
                );
            }
        };
        FakeReply::Message(json!({"jsonrpc": "2.0", "id": id, "result": reply}))
    })
}

fn manager_with_fake(
    handler: Handler,
    timeout: Duration,
) -> (McpManager, Arc<Mutex<Vec<Value>>>, Arc<AtomicUsize>) {
    let sent = Arc::new(Mutex::new(Vec::new()));
    let connections = Arc::new(AtomicUsize::new(0));
    let sent_clone = sent.clone();
    let connections_clone = connections.clone();
    let factory: TransportFactory = Arc::new(move |_config: &McpServerConfig| {
        connections_clone.fetch_add(1, Ordering::SeqCst);
        Ok(Box::new(FakeTransport {
            handler: handler.clone(),
            sent: sent_clone.clone(),
            incoming: VecDeque::new(),
        }) as Box<dyn Transport>)
    });
    (
        McpManager::with_factory(factory).with_timeout(timeout),
        sent,
        connections,
    )
}

fn stdio_config(name: &str) -> McpServerConfig {
    McpServerConfig {
        name: name.to_owned(),
        transport: McpTransport::Stdio,
        command: Some("fake".to_owned()),
        args: None,
        env: None,
        cwd: None,
        url: None,
        headers: None,
    }
}

fn read_json(path: &Path) -> Value {
    serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap()
}

#[test]
fn mcp_config_reads_new_and_legacy_shapes_and_persists_edits() {
    let dir = TempDir::new().unwrap();
    let data = dir.path();
    let file = data.join("mcp.json");
    assert!(mcp_file_configs(data).is_empty());
    fs::write(&file, "{ not json").unwrap();
    assert!(mcp_file_configs(data).is_empty());
    fs::write(&file, json!({"mcpServers": {"local": {"command": "node", "args": ["server.js"]}, "remote": "https://mcp.example/sse"}}).to_string()).unwrap();
    let configs = mcp_file_configs(data);
    assert_eq!(
        configs
            .iter()
            .map(|c| (c.name.clone(), c.transport))
            .collect::<Vec<_>>(),
        vec![
            ("local".to_owned(), McpTransport::Stdio),
            ("remote".to_owned(), McpTransport::Http)
        ]
    );
    assert_eq!(configs[1].url.as_deref(), Some("https://mcp.example/sse"));

    let raw = json!({"mcp": {"local": {"command": "node", "args": ["old.js"]}}});
    let env = BTreeMap::from([("MCP_SERVERS".to_owned(), json!({"fromEnv": {"url": "https://env.example/mcp"}, "local": {"command": "node", "args": ["env.js"]}}).to_string())]);
    let from_config = mcp_server_configs(Some(&raw), &env);
    assert_eq!(
        from_config
            .iter()
            .find(|c| c.name == "local")
            .unwrap()
            .args
            .as_deref(),
        Some(&["old.js".to_owned()][..]),
        "config beats MCP_SERVERS"
    );
    assert!(from_config.iter().any(|c| c.name == "fromEnv"));
    let merged = merge_mcp_configs(&[from_config, mcp_file_configs(data)]);
    assert_eq!(
        merged
            .iter()
            .find(|c| c.name == "local")
            .unwrap()
            .args
            .as_deref(),
        Some(&["server.js".to_owned()][..]),
        "manifest beats config"
    );
    assert_eq!(merged.len(), 3);
    fs::write(
        &file,
        json!({"servers": {"flat": {"command": "node", "args": ["x.js"]}}}).to_string(),
    )
    .unwrap();
    assert_eq!(
        mcp_file_configs(data)
            .iter()
            .map(|c| c.name.clone())
            .collect::<Vec<_>>(),
        vec!["flat"]
    );

    let other = TempDir::new().unwrap();
    let other_file = other.path().join("mcp.json");
    upsert_mcp_server(other.path(), &json!({"name": "remote", "url": "https://mcp.example/sse", "headers": {"Authorization": "Bearer secret-header"}})).unwrap();
    upsert_mcp_server(other.path(), &json!({"name": "local", "command": "node", "args": ["server.js", "--flag"], "env": {"API_TOKEN": "secret-env"}})).unwrap();
    assert!(!other.path().join("kou.config.json").exists());
    let entries: Vec<_> = fs::read_dir(other.path())
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(
        entries,
        vec!["mcp.json"],
        "atomic write leaves no temp file"
    );
    let saved = read_json(&other_file);
    assert_eq!(
        saved["mcpServers"]["remote"]["headers"]["Authorization"],
        "Bearer secret-header"
    );
    assert_eq!(saved["mcpServers"]["local"]["args"][1], "--flag");

    let inventory = vec![McpInventoryItem {
        name: "local".to_owned(),
        active: true,
        tools: vec!["search".to_owned()],
    }];
    let listed = list_mcp_servers(other.path(), Some(&json!({})), &inventory, &BTreeMap::new());
    let local_view = listed.iter().find(|s| s.name == "local").unwrap();
    let remote_view = listed.iter().find(|s| s.name == "remote").unwrap();
    assert!(
        local_view.has_env
            && !local_view.has_headers
            && local_view.active
            && local_view.tools == ["search"]
    );
    assert!(!remote_view.has_env && remote_view.has_headers && !remote_view.active);
    let serialized = serde_json::to_string(&listed).unwrap();
    for secret in ["secret-header", "secret-env", "Authorization", "API_TOKEN"] {
        assert!(!serialized.contains(secret), "{secret} never travels");
    }

    set_mcp_server_access(
        other.path(),
        Some(&json!("remote")),
        &json!({"readOnly": true, "tools": {"query": "deny"}}),
    )
    .unwrap();
    upsert_mcp_server(
        other.path(),
        &json!({"name": "remote", "url": "https://mcp.example/v2"}),
    )
    .unwrap();
    let saved = read_json(&other_file);
    assert_eq!(
        saved["mcpServers"]["remote"]["url"],
        "https://mcp.example/v2"
    );
    assert_eq!(
        saved["mcpServers"]["remote"]["headers"]["Authorization"],
        "Bearer secret-header"
    );
    assert_eq!(
        saved["mcpServers"]["remote"]["kouAccess"],
        json!({"readOnly": true, "ask": false, "tools": {"query": "deny"}})
    );
    set_mcp_server_access(
        other.path(),
        Some(&json!("remote")),
        &json!({"ask": true, "tools": {"write": "ask"}}),
    )
    .unwrap();
    assert_eq!(
        read_json(&other_file)["mcpServers"]["remote"]["kouAccess"],
        json!({"readOnly": true, "ask": true, "tools": {"query": "deny", "write": "ask"}})
    );
    upsert_mcp_server(
        other.path(),
        &json!({"name": "remote", "command": "npx", "args": ["mcp"]}),
    )
    .unwrap();
    let entry = &read_json(&other_file)["mcpServers"]["remote"];
    assert!(
        entry.get("url").is_none()
            && entry["command"] == "npx"
            && entry["kouAccess"]["readOnly"] == true
    );
    remove_mcp_server(other.path(), Some(&json!("remote"))).unwrap();
    assert!(read_json(&other_file)["mcpServers"].get("remote").is_none());
    assert!(matches!(
        remove_mcp_server(other.path(), Some(&json!("remote"))),
        Err(McpManifestError { status: 404, .. })
    ));

    let legacy = TempDir::new().unwrap();
    let legacy_file = legacy.path().join("mcp.json");
    fs::write(
        &legacy_file,
        json!({"servers": {"old": {"url": "https://old.example/mcp"}}, "extra": 1}).to_string(),
    )
    .unwrap();
    upsert_mcp_server(
        legacy.path(),
        &json!({"name": "fresh", "url": "http://127.0.0.1:9000/mcp"}),
    )
    .unwrap();
    let raw = read_json(&legacy_file);
    assert_eq!(
        (
            &raw["servers"]["fresh"]["url"],
            &raw["servers"]["old"]["url"],
            &raw["extra"]
        ),
        (
            &json!("http://127.0.0.1:9000/mcp"),
            &json!("https://old.example/mcp"),
            &json!(1)
        )
    );
    let before = fs::read_to_string(&legacy_file).unwrap();
    for bad in [
        json!({"name": "bad name", "url": "https://x.example"}),
        json!({"name": "x", "url": "http://remote.example/mcp"}),
        json!({"name": "x", "url": "https://user:pass@x.example"}),
        json!({"name": "x", "url": "https://x.example/?q=1"}),
        json!({"name": "x", "command": "   "}),
        json!({"name": "x", "command": "node", "args": [1]}),
        json!({"name": "x", "command": "node", "env": {"A": 1}}),
        json!({"name": "x", "url": "https://x.example", "command": "node"}),
        json!({"name": "x"}),
        json!({"name": "x", "url": "https://x.example", "extra": true}),
    ] {
        assert!(upsert_mcp_server(legacy.path(), &bad).is_err(), "{bad:?}");
    }
    for bad in [
        json!({"tools": {"t": "allow"}}),
        json!({"readOnly": "yes"}),
        json!({"extra": true}),
    ] {
        assert!(set_mcp_server_access(legacy.path(), Some(&json!("fresh")), &bad).is_err());
    }
    assert_eq!(
        fs::read_to_string(&legacy_file).unwrap(),
        before,
        "invalid writes leave the manifest untouched"
    );
    assert_eq!(
        set_mcp_server_access(
            legacy.path(),
            Some(&json!("missing")),
            &json!({"ask": true})
        )
        .unwrap_err()
        .status,
        404
    );
    fs::write(&legacy_file, "{ not json").unwrap();
    assert!(
        upsert_mcp_server(
            legacy.path(),
            &json!({"name": "x", "url": "https://x.example"})
        )
        .unwrap_err()
        .to_string()
        .contains("not valid JSON")
    );
    assert_eq!(fs::read_to_string(&legacy_file).unwrap(), "{ not json");
    assert!(mark_mcp_reload(legacy.path()).unwrap().exists());
}

#[test]
fn mcp_access_file_is_read_safely_and_invalid_files_block() {
    let dir = TempDir::new().unwrap();
    let file = dir.path().join("mcp.json");
    assert_eq!(read_mcp_access(dir.path(), "srv"), McpAccessLookup::None);
    fs::write(&file, json!({"srv": {"url": "http://mock", "kouAccess": {"readOnly": true, "tools": {"query": "deny", "write": "ask"}}}}).to_string()).unwrap();
    let McpAccessLookup::Ok(data) = read_mcp_access(dir.path(), "srv") else {
        panic!("expected access")
    };
    assert!(data.read_only && !data.ask);
    assert_eq!(
        (data.tools.get("query"), data.tools.get("write")),
        (Some(&McpToolRule::Deny), Some(&McpToolRule::Ask))
    );
    let access = policy_access(dir.path(), "srv");
    assert!(access.read_only && !access.ask && access.invalid.is_none());
    assert_eq!(
        (access.tools.get("query"), access.tools.get("write")),
        (Some(&ActionRule::Deny), Some(&ActionRule::Ask))
    );
    fs::write(
        &file,
        json!({"servers": {"srv": {"url": "https://x.example", "kouAccess": {"ask": true}}}})
            .to_string(),
    )
    .unwrap();
    assert!(matches!(read_mcp_access(dir.path(), "srv"), McpAccessLookup::Ok(data) if data.ask));
    assert_eq!(
        (
            read_mcp_access(dir.path(), "other"),
            read_mcp_access(dir.path(), "__proto__")
        ),
        (McpAccessLookup::None, McpAccessLookup::None)
    );

    for (content, needle) in [
        ("{ not json".to_owned(), "not valid JSON"),
        ("[]".to_owned(), "not a JSON object"),
        (
            json!({"servers": {}, "mcpServers": {}}).to_string(),
            "ambiguous",
        ),
        (
            json!({"srv": {"url": "https://x.example", "kouAccess": []}}).to_string(),
            "not an object",
        ),
        (
            json!({"srv": {"url": "https://x.example", "kouAccess": {"readOnly": "yes"}}})
                .to_string(),
            "not a boolean",
        ),
        (
            json!({"srv": {"url": "https://x.example", "kouAccess": {"tools": {"x": "allow"}}}})
                .to_string(),
            "not ask or deny",
        ),
        (
            json!({"srv": {"url": "https://x.example", "kouAccess": {"extra": true}}}).to_string(),
            "unknown MCP permission",
        ),
    ] {
        fs::write(&file, content).unwrap();
        match read_mcp_access(dir.path(), "srv") {
            McpAccessLookup::Invalid(reason) => {
                assert!(reason.contains(needle), "{reason} should mention {needle}")
            }
            other => panic!("expected invalid lookup, got {other:?}"),
        }
        let access = policy_access(dir.path(), "srv");
        assert!(
            access
                .invalid
                .as_deref()
                .is_some_and(|reason| reason.contains(needle))
        );
        let policy = Policy::new(PolicyOptions::default()).with_mcp_access("srv", access);
        let verdict = policy.check(
            "mcp",
            Some(&json!({"server": "srv", "tool": "search", "readOnly": true})),
        );
        assert_eq!(verdict.mode, PermissionMode::Blocked);
        assert!(verdict.reason.contains(needle));
    }
}

#[tokio::test]
async fn client_initializes_lists_and_calls_tools_over_a_fake_transport() {
    let tools = json!([
        {"name": "search", "description": "Search notes", "inputSchema": {"type": "object", "properties": {"q": {"type": "string"}}}, "annotations": {"readOnlyHint": true}},
        {"name": "write", "description": "Write notes", "inputSchema": {"type": "object", "properties": {}}}
    ]);
    let handler = fake_server(tools, |message| {
        let name = message["params"]["name"].as_str().unwrap_or("");
        let content = if name == "search" {
            json!([{"type": "text", "text": "found"}, {"type": "text", "text": "more"}])
        } else {
            json!([{"type": "text", "text": "written"}])
        };
        CallOutcome::Result(json!({"content": content}))
    });
    let (mut manager, sent, connections) = manager_with_fake(handler, Duration::from_secs(2));
    let config = stdio_config("notes");
    manager.connect(std::slice::from_ref(&config)).await;
    let inventory = manager.inventory();
    assert!(inventory[0].active && inventory[0].tools == ["search", "write"]);
    let search = manager
        .catalog()
        .into_iter()
        .find(|tool| tool.name == "search")
        .unwrap();
    assert!(search.read_only && search.description.as_deref() == Some("Search notes"));
    assert_eq!(
        search.input_schema,
        json!({"type": "object", "properties": {"q": {"type": "string"}}})
    );
    let result = search.call(json!({"q": "mcp"})).await.unwrap();
    assert_eq!(
        (
            result["content"][0]["text"].as_str(),
            result["content"][1]["text"].as_str()
        ),
        (Some("found"), Some("more"))
    );

    let messages = sent.lock().unwrap().clone();
    assert_eq!(
        messages
            .iter()
            .map(|m| m["method"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec![
            "initialize",
            "notifications/initialized",
            "tools/list",
            "tools/call"
        ]
    );
    assert_eq!(messages[0]["params"]["clientInfo"]["name"], "kou");
    assert!(messages[1].get("id").is_none());
    assert_eq!(
        (
            &messages[3]["params"]["name"],
            &messages[3]["params"]["arguments"]
        ),
        (&json!("search"), &json!({"q": "mcp"}))
    );
    assert_eq!(connections.load(Ordering::SeqCst), 1);
    manager.restart(std::slice::from_ref(&config)).await;
    assert_eq!(connections.load(Ordering::SeqCst), 2);
    assert!(manager.inventory()[0].active);
    assert!(
        manager.remove_server("notes").await
            && manager.inventory().is_empty()
            && !manager.remove_server("notes").await
    );
}

#[tokio::test]
async fn server_errors_propagate_and_requests_time_out() {
    let tools = json!([{"name": "search", "inputSchema": {"type": "object"}}]);
    let handler = fake_server(tools.clone(), |_| {
        CallOutcome::Error(-32601, "tool exploded".to_owned())
    });
    let (mut manager, _sent, connections) = manager_with_fake(handler, Duration::from_secs(2));
    manager.connect(&[stdio_config("srv")]).await;
    let tool = manager.catalog().into_iter().next().unwrap();
    let error = tool.call(json!({})).await.unwrap_err();
    assert!(
        matches!(&error, McpError::Rpc { code: -32601, message } if message == "tool exploded")
    );
    assert_eq!(
        connections.load(Ordering::SeqCst),
        1,
        "a server error is not retried"
    );
    manager.close().await;

    let hanging: Handler = Arc::new(|message: &Value| {
        if message.get("id").is_some() {
            FakeReply::Hang
        } else {
            FakeReply::None
        }
    });
    let mut client = McpClient::new(
        Box::new(FakeTransport {
            handler: hanging,
            sent: Arc::new(Mutex::new(Vec::new())),
            incoming: VecDeque::new(),
        }),
        Duration::from_millis(40),
    );
    assert!(matches!(
        client.initialize().await.unwrap_err(),
        McpError::Timeout(_)
    ));

    let hanging_call = fake_server(tools, |_| CallOutcome::Hang);
    let (mut manager, _sent, _connections) =
        manager_with_fake(hanging_call, Duration::from_millis(40));
    manager.connect(&[stdio_config("srv")]).await;
    let error = manager
        .catalog()
        .into_iter()
        .next()
        .unwrap()
        .call(json!({}))
        .await
        .unwrap_err();
    assert!(error.to_string().contains("may have run"), "{error}");
}

#[tokio::test]
async fn mcp_tool_runs_through_tool_registry_and_policy_access_rules() {
    let dir = TempDir::new().unwrap();
    fs::write(
        dir.path().join("mcp.json"),
        json!({"notes": {"url": "https://notes.example/mcp", "kouAccess": {"readOnly": true}}})
            .to_string(),
    )
    .unwrap();
    let calls = Arc::new(Mutex::new(Vec::<String>::new()));
    let calls_clone = calls.clone();
    let tools = json!([
        {"name": "search", "description": "Search notes", "inputSchema": {"type": "object", "properties": {"q": {"type": "string"}}}, "annotations": {"readOnlyHint": true}},
        {"name": "delete", "inputSchema": {"type": "object"}},
        {"name": "fails", "inputSchema": {"type": "object"}}
    ]);
    let handler = fake_server(tools, move |message| {
        let name = message["params"]["name"].as_str().unwrap_or("").to_owned();
        calls_clone.lock().unwrap().push(name.clone());
        if name == "fails" {
            CallOutcome::Result(
                json!({"content": [{"type": "text", "text": "boom"}], "isError": true}),
            )
        } else {
            CallOutcome::Result(
                json!({"content": [{"type": "text", "text": format!("ran {name}")}]}),
            )
        }
    });
    let (mut manager, _sent, _connections) = manager_with_fake(handler, Duration::from_secs(2));
    manager.connect(&[stdio_config("notes")]).await;
    let manager = Arc::new(tokio::sync::RwLock::new(manager));
    let policy = Policy::new(PolicyOptions::default())
        .with_mcp_access("notes", policy_access(dir.path(), "notes"));
    let mut registry = ToolRegistry::new();
    registry
        .register(Arc::new(McpDispatchTool::new(manager.clone())))
        .unwrap();
    let descriptors = manager.read().await.descriptors_for("notes");
    let search = descriptors
        .iter()
        .find(|d| d.name == "search")
        .unwrap()
        .clone();
    let fails = descriptors
        .iter()
        .find(|d| d.name == "fails")
        .unwrap()
        .clone();
    let search_tool = McpTool::new(search.clone());
    assert_eq!(
        (
            search_tool.parameters()["type"].as_str(),
            search_tool.description().as_str()
        ),
        (Some("object"), "Search notes")
    );
    registry.register(Arc::new(search_tool)).unwrap();

    let blocked = registry
        .run(
            &policy,
            None,
            "mcp",
            json!({"server": "notes", "tool": "delete", "arguments": {}}),
        )
        .await
        .unwrap_err();
    assert!(matches!(blocked, ToolError::Denied(_)) && blocked.to_string().contains("read-only"));
    assert!(
        calls.lock().unwrap().is_empty(),
        "a blocked tool never reaches the server"
    );
    let output = registry.run(&policy, None, "mcp", json!({"server": "notes", "tool": "search", "readOnly": true, "arguments": {"q": "hello"}})).await.unwrap();
    let output: Value = serde_json::from_str(
        output
            .content
            .trim_start_matches("<untrusted tool=\"mcp\">\n")
            .trim_end_matches("\n</untrusted>"),
    )
    .unwrap();
    assert!(
        output["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("ran search")
    );

    let mut direct = ToolRegistry::new();
    direct.register(Arc::new(McpTool::new(search))).unwrap();
    direct.register(Arc::new(McpTool::new(fails))).unwrap();
    let allow = Policy::new(PolicyOptions::default());
    assert_eq!(
        direct
            .run(&allow, None, "mcp__notes__search", json!({"q": "hi"}))
            .await
            .unwrap()
            .content,
        "ran search"
    );
    let failed = direct
        .run(&allow, None, "mcp__notes__fails", json!({}))
        .await
        .unwrap_err();
    assert!(matches!(&failed, ToolError::Failed(text) if text == "boom"));
    assert_eq!(*calls.lock().unwrap(), vec!["search", "search", "fails"]);

    fs::write(dir.path().join("mcp.json"), "{ not json").unwrap();
    let invalid_policy = Policy::new(PolicyOptions::default())
        .with_mcp_access("notes", policy_access(dir.path(), "notes"));
    let denied = registry
        .run(
            &invalid_policy,
            None,
            "mcp",
            json!({"server": "notes", "tool": "search", "readOnly": true, "arguments": {}}),
        )
        .await
        .unwrap_err();
    assert!(denied.to_string().contains("mcp.json"), "{denied}");
    assert_eq!(
        calls.lock().unwrap().len(),
        3,
        "invalid access blocks before calling the server"
    );
}

#[tokio::test]
async fn stdio_transport_spawns_a_child_process_and_closes_it() {
    let dir = TempDir::new().unwrap();
    let source = dir.path().join("fake_server.rs");
    let binary = dir.path().join(if cfg!(windows) {
        "fake_server.exe"
    } else {
        "fake_server"
    });
    fs::write(&source, r#"use std::io::{self, BufRead, Write};
fn field<'a>(line: &'a str, key: &str) -> &'a str {
    let pat = format!("\"{key}\":");
    let Some(rest) = line.find(&pat).map(|i| line[i + pat.len()..].trim_start()) else { return "" };
    if let Some(s) = rest.strip_prefix('"') { return &s[..s.find('"').unwrap_or(s.len())]; }
    &rest[..rest.find(|c: char| !c.is_ascii_digit()).unwrap_or(rest.len())]
}
fn main() {
    let (stdin, mut out) = (io::stdin(), io::stdout());
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let id = field(&line, "id");
        if id.is_empty() { continue; }
        let result = match field(&line, "method") {
            "initialize" => "{\"protocolVersion\":\"2025-06-18\",\"capabilities\":{},\"serverInfo\":{\"name\":\"fake\",\"version\":\"1\"}}",
            "tools/list" => "{\"tools\":[{\"name\":\"echo\",\"description\":\"Echo\",\"inputSchema\":{\"type\":\"object\",\"properties\":{}}}]}",
            "tools/call" => "{\"content\":[{\"type\":\"text\",\"text\":\"pong\"}]}",
            _ => "{}",
        };
        writeln!(out, "{{\"jsonrpc\":\"2.0\",\"id\":{id},\"result\":{result}}}").unwrap();
        out.flush().unwrap();
    }
}
"#).unwrap();
    let rustc = std::env::var("RUSTC").unwrap_or_else(|_| "rustc".to_owned());
    let compiled = Command::new(rustc)
        .args(["--edition=2021", "--crate-name", "mcp_fake_server"])
        .arg(&source)
        .arg("-o")
        .arg(&binary)
        .output()
        .expect("rustc builds the fake stdio server");
    assert!(
        compiled.status.success(),
        "{}",
        String::from_utf8_lossy(&compiled.stderr)
    );

    let mut config = stdio_config("stdio");
    config.command = Some(binary.to_string_lossy().into_owned());
    let mut manager = McpManager::new().with_timeout(Duration::from_secs(5));
    manager.connect(std::slice::from_ref(&config)).await;
    assert!(manager.inventory()[0].active && manager.inventory()[0].tools == ["echo"]);
    let result = manager
        .catalog()
        .into_iter()
        .next()
        .unwrap()
        .call(json!({}))
        .await
        .unwrap();
    assert_eq!(result["content"][0]["text"], "pong");
    manager.close().await;
    assert!(manager.inventory().is_empty());
    let missing = McpServerConfig {
        command: Some("definitely-not-a-real-program-for-mcp".to_owned()),
        ..stdio_config("missing")
    };
    assert!(
        StdioTransport::spawn(&missing).is_err(),
        "a command that does not exist fails to spawn"
    );
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum HttpMode {
    Normal,
    LoseSessionOnFirstCall,
    ServerErrorOnCall,
}

struct HttpRecord {
    method: String,
    headers: BTreeMap<String, String>,
    body: Value,
}

struct HttpState {
    mode: HttpMode,
    records: Mutex<Vec<HttpRecord>>,
    session: Mutex<String>,
    initializes: AtomicUsize,
    calls: AtomicUsize,
}

fn header_text(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
}

async fn http_mcp_handler(
    State(state): State<Arc<HttpState>>,
    method: Method,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let parsed: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let recorded_headers = headers
        .iter()
        .filter_map(|(name, value)| {
            value
                .to_str()
                .ok()
                .map(|value| (name.as_str().to_owned(), value.to_owned()))
        })
        .collect();
    state.records.lock().unwrap().push(HttpRecord {
        method: method.as_str().to_owned(),
        headers: recorded_headers,
        body: parsed.clone(),
    });
    if method == Method::DELETE {
        return StatusCode::NO_CONTENT.into_response();
    }
    let rpc_method = parsed.get("method").and_then(Value::as_str).unwrap_or("");
    let id = parsed.get("id").cloned().unwrap_or(Value::Null);
    if rpc_method == "initialize" {
        let count = state.initializes.fetch_add(1, Ordering::SeqCst) + 1;
        let session = format!("session-{count}");
        *state.session.lock().unwrap() = session.clone();
        let reply = json!({"jsonrpc": "2.0", "id": id, "result": {"protocolVersion": "2025-06-18", "capabilities": {}, "serverInfo": {"name": "remote", "version": "1"}}});
        return axum::http::Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "application/json")
            .header("mcp-session-id", session)
            .body(Body::from(reply.to_string()))
            .unwrap();
    }
    let current_session = state.session.lock().unwrap().clone();
    if header_text(&headers, "mcp-session-id").as_deref() != Some(current_session.as_str())
        || header_text(&headers, "mcp-protocol-version").as_deref() != Some("2025-06-18")
    {
        return StatusCode::BAD_REQUEST.into_response();
    }
    if rpc_method == "notifications/initialized" {
        return StatusCode::ACCEPTED.into_response();
    }
    if rpc_method == "tools/list" {
        let reply = json!({"jsonrpc": "2.0", "id": id, "result": {"tools": [
            {"name": "search", "description": "Search", "inputSchema": {"type": "object", "properties": {"q": {"type": "string"}}}, "annotations": {"readOnlyHint": true}},
            {"name": "write", "description": "Write", "inputSchema": {"type": "object", "properties": {}}}
        ]}});
        return axum::http::Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(reply.to_string()))
            .unwrap();
    }
    if rpc_method == "tools/call" {
        let call = state.calls.fetch_add(1, Ordering::SeqCst);
        match state.mode {
            HttpMode::LoseSessionOnFirstCall if call == 0 => {
                return StatusCode::NOT_FOUND.into_response();
            }
            HttpMode::ServerErrorOnCall => {
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
            _ => {}
        }
        let name = parsed["params"]["name"].as_str().unwrap_or("");
        let text = if name == "search" { "pong" } else { "written" };
        let reply = json!({"jsonrpc": "2.0", "id": id, "result": {"content": [{"type": "text", "text": text}]}}).to_string();
        let split = reply.find("\"id\"").unwrap_or(reply.len());
        let chunks = [
            ": keepalive\n\n".to_owned(),
            format!("event: message\ndata: {}", &reply[..split]),
            format!("\ndata: {}\n\n", &reply[split..]),
        ];
        let stream = futures_util::stream::iter(
            chunks
                .into_iter()
                .map(|chunk| Ok::<_, std::io::Error>(Bytes::from(chunk))),
        );
        return axum::http::Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/event-stream")
            .body(Body::from_stream(stream))
            .unwrap();
    }
    StatusCode::NOT_FOUND.into_response()
}

async fn start_http_server(mode: HttpMode) -> (String, Arc<HttpState>) {
    let state = Arc::new(HttpState {
        mode,
        records: Mutex::new(Vec::new()),
        session: Mutex::new(String::new()),
        initializes: AtomicUsize::new(0),
        calls: AtomicUsize::new(0),
    });
    let app = Router::new()
        .route("/mcp", any(http_mcp_handler))
        .with_state(state.clone());
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}/mcp"), state)
}

fn http_config(name: &str, url: &str) -> McpServerConfig {
    McpServerConfig {
        name: name.to_owned(),
        transport: McpTransport::Http,
        command: None,
        args: None,
        env: None,
        cwd: None,
        url: Some(url.to_owned()),
        headers: Some(BTreeMap::from([
            ("Authorization".to_owned(), "Bearer test-token".to_owned()),
            ("X-Workspace".to_owned(), "example".to_owned()),
        ])),
    }
}

#[tokio::test]
async fn http_transport_streams_handshake_tools_calls_and_closes_session() {
    let (url, state) = start_http_server(HttpMode::Normal).await;
    let config = http_config("remote", &url);
    let mut manager = McpManager::new().with_timeout(Duration::from_secs(5));
    manager.connect(std::slice::from_ref(&config)).await;
    let inventory = manager.inventory();
    assert!(
        inventory[0].active && inventory[0].tools == ["search", "write"],
        "{inventory:?}"
    );
    let search = manager
        .catalog()
        .into_iter()
        .find(|tool| tool.name == "search")
        .unwrap();
    let result = search.call(json!({"q": "mcp"})).await.unwrap();
    assert_eq!(result["content"][0]["text"], "pong");
    manager.close().await;

    let records = state.records.lock().unwrap();
    let posts: Vec<&HttpRecord> = records
        .iter()
        .filter(|record| record.method == "POST")
        .collect();
    assert_eq!(
        posts
            .iter()
            .map(|record| record.body["method"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec![
            "initialize",
            "notifications/initialized",
            "tools/list",
            "tools/call"
        ]
    );
    for post in &posts {
        assert_eq!(
            post.headers.get("content-type").map(String::as_str),
            Some("application/json")
        );
        assert!(post.headers.get("accept").is_some_and(
            |value| value.contains("application/json") && value.contains("text/event-stream")
        ));
        assert_eq!(
            post.headers.get("authorization").map(String::as_str),
            Some("Bearer test-token")
        );
        assert_eq!(
            post.headers.get("x-workspace").map(String::as_str),
            Some("example")
        );
    }
    assert!(!posts[0].headers.contains_key("mcp-session-id"));
    for post in &posts[1..] {
        assert_eq!(
            post.headers.get("mcp-session-id").map(String::as_str),
            Some("session-1")
        );
        assert_eq!(
            post.headers.get("mcp-protocol-version").map(String::as_str),
            Some("2025-06-18")
        );
    }
    assert_eq!(
        (
            posts[3].body["params"]["name"].as_str(),
            posts[3].body["params"]["arguments"]["q"].as_str()
        ),
        (Some("search"), Some("mcp"))
    );
    let delete = records
        .iter()
        .find(|record| record.method == "DELETE")
        .expect("close deletes the session");
    assert_eq!(
        delete.headers.get("mcp-session-id").map(String::as_str),
        Some("session-1")
    );
}

#[tokio::test]
async fn http_session_lost_reconnects_and_retries_a_non_read_only_call() {
    let (url, state) = start_http_server(HttpMode::LoseSessionOnFirstCall).await;
    let config = http_config("remote", &url);
    let mut manager = McpManager::new().with_timeout(Duration::from_secs(5));
    manager.connect(std::slice::from_ref(&config)).await;
    let write = manager
        .catalog()
        .into_iter()
        .find(|tool| tool.name == "write")
        .unwrap();
    assert!(!write.read_only);
    let result = write.call(json!({"text": "hi"})).await.unwrap();
    assert_eq!(result["content"][0]["text"], "written");
    manager.close().await;
    assert_eq!(state.initializes.load(Ordering::SeqCst), 2);
    assert_eq!(state.calls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn http_server_error_does_not_retry_a_non_read_only_call() {
    let (url, state) = start_http_server(HttpMode::ServerErrorOnCall).await;
    let config = http_config("remote", &url);
    let mut manager = McpManager::new().with_timeout(Duration::from_secs(5));
    manager.connect(std::slice::from_ref(&config)).await;
    let write = manager
        .catalog()
        .into_iter()
        .find(|tool| tool.name == "write")
        .unwrap();
    let error = write.call(json!({})).await.unwrap_err().to_string();
    assert!(
        error.contains("not retried because the tool is not declared read-only")
            && error.contains("may have run"),
        "{error}"
    );
    assert_eq!(state.initializes.load(Ordering::SeqCst), 1);
    assert_eq!(state.calls.load(Ordering::SeqCst), 1);
    manager.close().await;
}
