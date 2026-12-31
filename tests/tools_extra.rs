// Domain tools beyond the base set: todo over its JSON store, memory over the real store,
// vault metadata without secrets, and the pure send_message validation.
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use kou::tools::send_message::{ValidDelivery, extract_media, is_silent_text, validate_delivery};
use kou::tools::todo::{list_todo_items, parse_todo_json};
use kou::tools::{
    ActionRule, Policy, PolicyOptions, TodoTool, Tool, ToolError, ToolRegistry, ToolRule,
    extra_tools, register_extra_tools,
};
use serde_json::{Value, json};
use tempfile::tempdir;

const KEY_HEX: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

struct EnvGuard {
    previous: Option<String>,
}

impl EnvGuard {
    fn set(value: &str) -> Self {
        let previous = std::env::var("KOU_VAULT_KEY").ok();
        // SAFETY: this test file has a single test that touches this variable.
        unsafe { std::env::set_var("KOU_VAULT_KEY", value) };
        EnvGuard { previous }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        // SAFETY: same serialized access as set().
        unsafe {
            match &self.previous {
                Some(value) => std::env::set_var("KOU_VAULT_KEY", value),
                None => std::env::remove_var("KOU_VAULT_KEY"),
            }
        }
    }
}

fn registry_for(dir: &Path) -> ToolRegistry {
    let mut registry = ToolRegistry::new();
    register_extra_tools(&mut registry, dir, &dir.join("memory")).unwrap();
    registry
}

async fn call(
    registry: &ToolRegistry,
    policy: &Policy,
    name: &str,
    args: Value,
) -> Result<Value, ToolError> {
    let output = registry.run(policy, None, name, args).await?;
    Ok(serde_json::from_str(&output.content).expect("tool output is JSON"))
}

fn default_policy() -> Policy {
    Policy::new(PolicyOptions::default())
}

#[tokio::test]
async fn todo_tool_crud_due_filter_close_log_and_policy_gate() {
    let dir = tempdir().unwrap();
    let registry = registry_for(dir.path());
    let policy = default_policy();

    let empty = call(&registry, &policy, "todo", json!({})).await.unwrap();
    assert_eq!(empty, json!({"total": 0, "items": []}));

    let added = call(
        &registry,
        &policy,
        "todo",
        json!({"action": "add", "title": "  Buy milk  ", "content": "Details", "due": "2026-11-15", "context": "Check"}),
    )
    .await
    .unwrap();
    assert_eq!(added["ok"], json!(true));
    assert_eq!(added["created"], json!("t-1"));
    assert_eq!(added["item"]["title"], json!("Buy milk"));
    assert_eq!(added["item"]["content"], json!("Details"));
    assert_eq!(added["item"]["due"], json!("2026-11-15"));
    assert_eq!(added["item"]["sessionId"], json!("kou"));
    assert!(
        added["item"]["context"]
            .as_str()
            .unwrap()
            .ends_with("Check")
    );

    call(
        &registry,
        &policy,
        "todo",
        json!({"action": "add", "title": "Urgent", "due": "20-10-2026"}),
    )
    .await
    .unwrap();
    call(
        &registry,
        &policy,
        "todo",
        json!({"action": "add", "title": "Later", "due": "2026-12-01", "nextCheckAt": "2026-12-01T09:00:00Z"}),
    )
    .await
    .unwrap();

    let got = call(
        &registry,
        &policy,
        "todo",
        json!({"action": "get", "id": "t-1"}),
    )
    .await
    .unwrap();
    assert_eq!(got["item"]["title"], json!("Buy milk"));

    let updated = call(
        &registry,
        &policy,
        "todo",
        json!({"action": "update", "id": "t-1", "title": "New title", "due": "", "content": "", "context": "Still open"}),
    )
    .await
    .unwrap();
    assert_eq!(updated["ok"], json!(true));
    assert_eq!(updated["item"]["title"], json!("New title"));
    assert!(updated["item"]["due"].is_null());
    assert!(updated["item"]["content"].is_null());
    assert!(
        updated["item"]["context"]
            .as_str()
            .unwrap()
            .ends_with("Still open")
    );

    let stale = call(
        &registry,
        &policy,
        "todo",
        json!({"action": "update", "id": "t-1", "title": "X", "expectedUpdatedAt": "1999-01-01T00:00:00.000Z"}),
    )
    .await
    .unwrap();
    assert!(
        stale["error"]
            .as_str()
            .unwrap()
            .contains("Read the current item again")
    );

    let due_year = call(
        &registry,
        &policy,
        "todo",
        json!({"action": "list", "due": "2026-11-01"}),
    )
    .await
    .unwrap();
    assert_eq!(due_year["items"][0]["title"], json!("Urgent"));
    assert_eq!(due_year["total"], json!(1));
    let due_day_first = call(
        &registry,
        &policy,
        "todo",
        json!({"action": "list", "due": "01-12-2026"}),
    )
    .await
    .unwrap();
    let titles: Vec<&str> = due_day_first["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["title"].as_str().unwrap())
        .collect();
    assert_eq!(titles, vec!["Urgent", "Later"]);

    let bad_check = call(
        &registry,
        &policy,
        "todo",
        json!({"action": "update", "id": "t-1", "nextCheckAt": "tomorrow"}),
    )
    .await
    .unwrap();
    assert!(
        bad_check["error"]
            .as_str()
            .unwrap()
            .contains("ISO date-time")
    );
    let notified = call(
        &registry,
        &policy,
        "todo",
        json!({"action": "notify", "id": "t-1"}),
    )
    .await
    .unwrap();
    assert_eq!(notified["ok"], json!(true));
    assert_eq!(notified["notified"], json!("t-1"));
    let after = call(
        &registry,
        &policy,
        "todo",
        json!({"action": "get", "id": "t-1"}),
    )
    .await
    .unwrap();
    assert!(
        after["item"]["context"]
            .as_str()
            .unwrap()
            .ends_with("notified the owner")
    );

    let no_resolution = call(
        &registry,
        &policy,
        "todo",
        json!({"action": "delete", "id": "t-1"}),
    )
    .await
    .unwrap();
    assert!(
        no_resolution["error"]
            .as_str()
            .unwrap()
            .contains("resolution")
    );
    let closed = call(
        &registry,
        &policy,
        "todo",
        json!({"action": "delete", "id": "t-1", "resolution": "Bought it"}),
    )
    .await
    .unwrap();
    assert_eq!(closed["ok"], json!(true));
    assert_eq!(closed["closed_logged"], json!(true));
    assert_eq!(closed["context_added"], json!(false));
    let closures = fs::read_to_string(dir.path().join("todo/closures.jsonl")).unwrap();
    assert!(closures.contains("\"resolution\":\"Bought it\""));
    let next = call(
        &registry,
        &policy,
        "todo",
        json!({"action": "add", "title": "Fresh"}),
    )
    .await
    .unwrap();
    assert_eq!(next["created"], json!("t-4"));

    let missing = call(
        &registry,
        &policy,
        "todo",
        json!({"action": "get", "id": "t-99"}),
    )
    .await
    .unwrap();
    assert!(missing["error"].as_str().unwrap().contains("not found"));
    let reserved = call(
        &registry,
        &policy,
        "todo",
        json!({"action": "get", "id": "t-2", "reserve": true}),
    )
    .await
    .unwrap();
    assert!(reserved["error"].as_str().unwrap().contains("active run"));

    let mut rules = BTreeMap::new();
    rules.insert("todo".to_owned(), ToolRule::Whole(ActionRule::Deny));
    let deny = Policy::new(PolicyOptions {
        tool_rules: rules,
        ..PolicyOptions::default()
    });
    let denied = registry
        .run(&deny, None, "todo", json!({"action": "list"}))
        .await
        .unwrap_err();
    assert!(matches!(denied, ToolError::Denied(_)));

    let tool = TodoTool::with_clock(
        dir.path(),
        std::sync::Arc::new(|| "2026-06-01T10:00:00.000Z".to_owned()),
    );
    let direct = tool
        .run(json!({"action": "get", "id": "t-2"}))
        .await
        .unwrap();
    assert!(direct.content.contains("Urgent"));
}

#[test]
fn todo_store_skips_malformed_items_and_filters_comparable_dates() {
    let store = parse_todo_json(
        r#"{"next_id":5,"items":[
            {"id":"t-1","title":"kept","due":"20-10-2026"},
            {"id":"t-1","title":"duplicate"},
            {"id":"t-2"},
            {"title":"no id"},
            "not an object"
        ]}"#,
    )
    .unwrap();
    assert_eq!(store.next_id, 5);
    assert_eq!(store.items.len(), 1);
    assert_eq!(store.items[0].title, "kept");
    assert!(store.items[0].created_at.ends_with('Z'));
    let listed = list_todo_items(&store.items, Some("2026-11-01"));
    assert_eq!(listed.len(), 1);
    let none = list_todo_items(&store.items, Some("2026-10-01"));
    assert!(none.is_empty());
    assert!(
        parse_todo_json("not json")
            .unwrap_err()
            .to_string()
            .contains("items.json corrupted: invalid JSON")
    );
}

#[tokio::test]
async fn memory_tool_writes_reads_searches_moves_and_deletes_real_notes() {
    let dir = tempdir().unwrap();
    let memory_dir = dir.path().join("shared-memory");
    let mut registry = ToolRegistry::new();
    register_extra_tools(&mut registry, dir.path(), &memory_dir).unwrap();
    let policy = default_policy();

    let budget = call(
        &registry,
        &policy,
        "memory",
        json!({"action": "write", "path": "budget.md", "content": "# Budget\n\n5000 pesos."}),
    )
    .await
    .unwrap();
    assert_eq!(budget["changed"], json!(true));
    assert_eq!(budget["version"].as_str().unwrap().len(), 64);
    let v1 = budget["version"].as_str().unwrap().to_owned();

    let body = "# Bariloche\n\nThe October budget is in [[budget]].";
    let trip = call(
        &registry,
        &policy,
        "memory",
        json!({"action": "write", "path": "clients/trip.md", "content": body}),
    )
    .await
    .unwrap();
    assert_eq!(trip["changed"], json!(true));
    assert!(memory_dir.join("clients/trip.md").exists());

    let raw = call(
        &registry,
        &policy,
        "memory",
        json!({"action": "read", "path": "clients/trip.md", "raw": true}),
    )
    .await
    .unwrap();
    assert_eq!(raw["content"], json!(body));
    let expanded = call(
        &registry,
        &policy,
        "memory",
        json!({"action": "read", "path": "clients/trip.md"}),
    )
    .await
    .unwrap();
    assert_eq!(expanded["complete"], json!(true));
    let paths: Vec<&str> = expanded["documents"]
        .as_array()
        .unwrap()
        .iter()
        .map(|doc| doc["path"].as_str().unwrap())
        .collect();
    assert_eq!(paths, vec!["clients/trip.md", "budget.md"]);

    let search = call(
        &registry,
        &policy,
        "memory",
        json!({"action": "search", "keyword": ["Bariloche"]}),
    )
    .await
    .unwrap();
    assert_eq!(search["results"][0]["path"], json!("clients/trip.md"));
    assert!(
        !search["results"][0]["highlight"]
            .as_str()
            .unwrap()
            .is_empty()
    );
    let regex = call(
        &registry,
        &policy,
        "memory",
        json!({"action": "search", "regex": "\\d{4} pesos"}),
    )
    .await
    .unwrap();
    assert_eq!(regex["results"][0]["path"], json!("budget.md"));

    let updated = call(
        &registry,
        &policy,
        "memory",
        json!({"action": "write", "path": "budget.md", "content": "# Budget\n\n6000 pesos.", "version": v1}),
    )
    .await
    .unwrap();
    assert_eq!(updated["changed"], json!(true));
    let stale = call(
        &registry,
        &policy,
        "memory",
        json!({"action": "write", "path": "budget.md", "content": "stale", "version": v1}),
    )
    .await
    .unwrap_err();
    assert!(stale.to_string().contains("version changed"));

    let root = call(&registry, &policy, "memory", json!({"action": "list"}))
        .await
        .unwrap();
    assert_eq!(root["folders"], json!(["clients"]));
    assert_eq!(root["notes"], json!(["budget.md"]));
    assert_eq!(root["journal"], json!("journal/default"));
    assert_eq!(root["profile"].as_array().unwrap().len(), 2);

    let moved = call(
        &registry,
        &policy,
        "memory",
        json!({"action": "move", "path": "budget.md", "to": "old-budget.md"}),
    )
    .await
    .unwrap();
    assert_eq!(moved["moved"], json!(true));
    let incomplete = call(
        &registry,
        &policy,
        "memory",
        json!({"action": "read", "path": "clients/trip.md"}),
    )
    .await
    .unwrap();
    assert_eq!(incomplete["complete"], json!(false));
    assert_eq!(incomplete["omitted"][0]["path"], json!("budget.md"));
    let raw_old = call(
        &registry,
        &policy,
        "memory",
        json!({"action": "read", "path": "old-budget.md", "raw": true}),
    )
    .await
    .unwrap();
    let deleted = call(
        &registry,
        &policy,
        "memory",
        json!({"action": "delete", "path": "old-budget.md", "version": raw_old["version"]}),
    )
    .await
    .unwrap();
    assert_eq!(deleted["deleted"], json!("old-budget.md"));
    assert!(!memory_dir.join("old-budget.md").exists());

    let oversized = "x".repeat(1376);
    let limited = call(
        &registry,
        &policy,
        "memory",
        json!({"action": "write", "path": "profiles/default/USER.md", "content": oversized}),
    )
    .await
    .unwrap_err();
    assert!(limited.to_string().contains("exceeds limit"));
    let journal = call(
        &registry,
        &policy,
        "memory",
        json!({"action": "write", "path": "journal/default/25-11-2026.md", "content": "no"}),
    )
    .await
    .unwrap_err();
    assert!(journal.to_string().contains("read-only"));
}

#[tokio::test]
async fn vault_tool_manages_metadata_without_leaking_secrets() {
    let _env = EnvGuard::set(KEY_HEX);
    let dir = tempdir().unwrap();
    let registry = registry_for(dir.path());
    let policy = default_policy();

    let login = call(
        &registry,
        &policy,
        "vault",
        json!({
            "action": "add", "type": "login", "title": "Personal",
            "identifier": "me@example.com", "domain": "example.com", "password": "s3cret"
        }),
    )
    .await
    .unwrap();
    assert_eq!(login["ok"], json!(true));
    let login_id = login["credential"]["id"].as_str().unwrap().to_owned();
    assert_eq!(login["credential"]["title"], json!("Personal"));
    assert_eq!(login["credential"]["type"], json!("login"));
    let login_text = login.to_string();
    assert!(!login_text.contains("s3cret"));
    assert!(!login_text.contains("me@example.com"));
    assert!(!login_text.contains("example.com"));

    let card = call(
        &registry,
        &policy,
        "vault",
        json!({
            "action": "add", "type": "card", "title": "Personal card",
            "number": "4111111111111111", "expiry": "12/30", "cvv": "987"
        }),
    )
    .await
    .unwrap();
    let card_id = card["credential"]["id"].as_str().unwrap().to_owned();
    assert_eq!(card["credential"]["type"], json!("card"));

    let listed = call(&registry, &policy, "vault", json!({"action": "list"}))
        .await
        .unwrap();
    let credentials = listed["credentials"].as_array().unwrap();
    assert_eq!(credentials.len(), 2);
    for credential in credentials {
        assert_eq!(credential.as_object().unwrap().len(), 3);
        assert!(credential.get("id").is_some() && credential.get("title").is_some());
        assert!(credential.get("type").is_some());
    }
    let list_text = listed.to_string();
    for secret in [
        "s3cret",
        "me@example.com",
        "example.com",
        "4111111111111111",
        "password",
        "identifier",
        "cvv",
    ] {
        assert!(!list_text.contains(secret), "list exposed {secret}");
    }

    let got = call(
        &registry,
        &policy,
        "vault",
        json!({"action": "get", "id": login_id}),
    )
    .await
    .unwrap();
    assert_eq!(got["credential"]["title"], json!("Personal"));
    assert!(!got.to_string().contains("s3cret"));

    let updated = call(
        &registry,
        &policy,
        "vault",
        json!({
            "action": "update", "id": login_id, "type": "login", "title": "Renamed",
            "identifier": "me@example.com", "domain": "example.com", "password": "new-secret"
        }),
    )
    .await
    .unwrap();
    assert_eq!(updated["credential"]["title"], json!("Renamed"));
    assert!(!updated.to_string().contains("new-secret"));

    let status = call(&registry, &policy, "vault", json!({"action": "status"}))
        .await
        .unwrap();
    assert_eq!(status["hasPin"], json!(false));
    assert_eq!(status["legacy"], json!(true));

    let removed = call(
        &registry,
        &policy,
        "vault",
        json!({"action": "remove", "id": card_id}),
    )
    .await
    .unwrap();
    assert_eq!(removed["ok"], json!(true));
    let missing = call(
        &registry,
        &policy,
        "vault",
        json!({"action": "remove", "id": card_id}),
    )
    .await
    .unwrap();
    assert!(missing["error"].as_str().unwrap().contains("not found"));

    let bad_pin = call(
        &registry,
        &policy,
        "vault",
        json!({"action": "unlock", "pin": "12345"}),
    )
    .await
    .unwrap();
    assert_eq!(bad_pin["code"], json!("invalid_pin_format"));
    assert!(!bad_pin.to_string().contains("12345"));

    let vault = registry.get("vault").unwrap();
    let fill = vault
        .run(json!({"action": "fill", "credentialId": login_id}))
        .await
        .unwrap();
    let fill_json: Value = serde_json::from_str(&fill.content).unwrap();
    assert!(fill_json["error"].as_str().unwrap().contains("browser"));
}

#[tokio::test]
async fn send_message_validates_bubbles_media_silence_and_reactions() {
    let dir = tempdir().unwrap();
    let file = dir.path().join("report.txt");
    fs::write(&file, "report").unwrap();
    let path = file.to_string_lossy().into_owned();

    let delivered = validate_delivery(
        &json!({"kind": "message", "bubbles": [{"text": "first", "media": [path]}, {"text": "second"}]}),
        dir.path(),
    )
    .unwrap();
    match delivered {
        ValidDelivery::Bubbles { bubbles, reply_to } => {
            assert_eq!(reply_to, None);
            assert_eq!(bubbles.len(), 2);
            assert_eq!(bubbles[0].text, "first");
            assert_eq!(bubbles[0].media, vec![path.clone()]);
            assert_eq!(bubbles[1].text, "second");
            assert!(bubbles[1].media.is_empty());
        }
        other => panic!("unexpected delivery: {other:?}"),
    }

    let legacy = format!("Hola\nMEDIA:{path}");
    match validate_delivery(&json!({"kind": "message", "text": legacy}), dir.path()).unwrap() {
        ValidDelivery::Bubbles { bubbles, .. } => {
            assert_eq!(bubbles[0].text, "Hola");
            assert_eq!(bubbles[0].media, vec![path.clone()]);
        }
        other => panic!("unexpected legacy delivery: {other:?}"),
    }
    let (cleaned, media) = extract_media(&format!("a MEDIA:{path} b"));
    assert_eq!(media, vec![path.clone()]);
    assert_eq!(cleaned, "a  b");

    assert!(is_silent_text("[SILENT]"));
    assert!(is_silent_text("NO_REPLY"));
    assert!(is_silent_text("SILENT\nresto"));
    assert!(!is_silent_text(
        "the [SILENT] token in the middle is content"
    ));
    assert_eq!(
        validate_delivery(&json!({"kind": "message", "text": "[SILENT]"}), dir.path()).unwrap(),
        ValidDelivery::Silent
    );
    assert_eq!(
        validate_delivery(
            &json!({"kind": "message", "bubbles": [{"text": "[SILENT]"}]}),
            dir.path()
        )
        .unwrap(),
        ValidDelivery::Silent
    );
    let mixed = validate_delivery(
        &json!({"kind": "message", "bubbles": [{"text": "hi"}, {"text": "[SILENT]"}]}),
        dir.path(),
    )
    .unwrap_err();
    assert!(mixed.reason.contains("only bubble"));
    assert_eq!(mixed.index, Some(1));

    let both = validate_delivery(
        &json!({"kind": "message", "text": "hi", "bubbles": [{"text": "there"}]}),
        dir.path(),
    )
    .unwrap_err();
    assert!(both.reason.contains("not both"));
    let blank = validate_delivery(
        &json!({"kind": "message", "bubbles": [{"text": "   "}]}),
        dir.path(),
    )
    .unwrap_err();
    assert!(blank.reason.contains("non-whitespace"));

    let missing = dir.path().join("missing.txt");
    let broken = validate_delivery(
        &json!({"kind": "message", "bubbles": [{"text": "bad"}, {"media": [missing]}]}),
        dir.path(),
    )
    .unwrap_err();
    assert_eq!(broken.index, Some(1));
    assert!(broken.reason.contains("missing or unreadable"));
    let relative = validate_delivery(
        &json!({"kind": "message", "bubbles": [{"media": ["relative.txt"]}]}),
        dir.path(),
    )
    .unwrap_err();
    assert!(relative.reason.contains("path must be absolute"));

    let react = validate_delivery(
        &json!({"kind": "react", "replyTo": "12", "emoji": "👍"}),
        dir.path(),
    )
    .unwrap();
    assert_eq!(
        react,
        ValidDelivery::Emoji {
            emoji: "👍".to_owned(),
            reply_to: 12
        }
    );
    let reply = validate_delivery(
        &json!({"kind": "reply", "replyTo": 7, "text": "answer"}),
        dir.path(),
    )
    .unwrap();
    assert!(matches!(
        reply,
        ValidDelivery::Bubbles {
            reply_to: Some(7),
            ..
        }
    ));
    let no_target =
        validate_delivery(&json!({"kind": "react", "emoji": "👍"}), dir.path()).unwrap_err();
    assert!(no_target.reason.contains("replyTo"));
    let react_text = validate_delivery(
        &json!({"kind": "react", "replyTo": 3, "emoji": "👍", "text": "hi"}),
        dir.path(),
    )
    .unwrap_err();
    assert!(react_text.reason.contains("cannot include message text"));
    let bad_emoji = validate_delivery(
        &json!({"kind": "react", "replyTo": 3, "emoji": "ab"}),
        dir.path(),
    )
    .unwrap_err();
    assert!(bad_emoji.reason.contains("one emoji"));
}

#[test]
fn extra_tools_expose_expected_names_and_schemas() {
    let dir = tempdir().unwrap();
    let tools = extra_tools(dir.path().to_path_buf(), dir.path().join("memory"));
    let mut names: Vec<&str> = tools.iter().map(|tool| tool.name()).collect();
    names.sort();
    assert_eq!(names, vec!["memory", "todo", "vault"]);

    let todo = tools.iter().find(|tool| tool.name() == "todo").unwrap();
    assert_eq!(todo.parameters()["type"], json!("object"));
    assert_eq!(
        todo.parameters()["properties"]["action"]["enum"],
        json!(["add", "list", "get", "update", "delete", "notify"])
    );
    assert!(!todo.description().is_empty());

    let memory = tools.iter().find(|tool| tool.name() == "memory").unwrap();
    assert_eq!(
        memory.parameters()["properties"]["action"]["enum"],
        json!(["search", "list", "read", "write", "move", "delete"])
    );
    assert!(memory.parameters()["properties"]["version"].is_object());

    let vault = tools.iter().find(|tool| tool.name() == "vault").unwrap();
    let vault_parameters = vault.parameters();
    let actions = vault_parameters["properties"]["action"]["enum"]
        .as_array()
        .unwrap();
    for action in ["list", "fill", "result"] {
        assert!(
            actions.iter().any(|value| value == action),
            "missing {action}"
        );
    }
    assert!(vault.parameters()["properties"]["credentialId"].is_object());

    let mut registry = ToolRegistry::new();
    register_extra_tools(&mut registry, dir.path(), &dir.path().join("memory")).unwrap();
    assert_eq!(registry.names(), vec!["memory", "todo", "vault"]);
}
