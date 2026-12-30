// Records in SQLite and the manual's Markdown tree: storage, search, tools and persisted formats.
use std::fs;
use std::sync::Arc;

use kou::manual::store::{ManualDoc, load_docs, manual_dir, parse_doc, save_doc};
use kou::manual::{
    ManualContext, SearchInput, manual_search, register_manual_tools, search_inputs,
};
use kou::memory::{Embedder, MemoryError};
use kou::record::RecordTool;
use kou::storage::with_db;
use kou::tools::{Policy, PolicyOptions, ToolError, ToolRegistry};
use serde_json::{Value, json};
use tempfile::tempdir;

async fn call(registry: &ToolRegistry, name: &str, args: Value) -> Result<Value, ToolError> {
    let policy = Policy::new(PolicyOptions::default());
    let output = registry.run(&policy, None, name, args).await?;
    Ok(serde_json::from_str(&output.content).expect("json tool output"))
}

fn err_text(result: Result<Value, ToolError>) -> String {
    result.unwrap_err().to_string()
}

fn err_json(value: Value) -> String {
    value["error"].as_str().unwrap().to_owned()
}

fn policy_doc() -> ManualDoc {
    ManualDoc {
        id: "P-PRICE".into(),
        kind: "info".into(),
        state: "current".into(),
        route: "money > prices".into(),
        since: "2026-01-01".into(),
        version: 1,
        requires: vec![],
        covers: None,
        does_not_cover: None,
        body: "A class is refunded at the price per class, minus one class.".into(),
        file: "p-price.md".into(),
    }
}

fn situation_doc() -> ManualDoc {
    ManualDoc {
        id: "S-REFUND".into(), kind: "situation".into(), state: "current".into(),
        route: "money > refunds".into(), since: "2026-01-01".into(), version: 1,
        requires: vec!["P-PRICE".into()],
        covers: Some("the member leaves the plan and asks for the unused classes back".into()),
        does_not_cover: Some("a payment that does not appear in the system: that is S-PAYMENT".into()),
        body: "1. Confirm the member is leaving.\n2. Count the unused classes and refund at the price per class.".into(),
        file: "s-refund.md".into(),
    }
}

fn record_registry(dir: &std::path::Path) -> ToolRegistry {
    let mut registry = ToolRegistry::new();
    registry.register(Arc::new(RecordTool::new(dir))).unwrap();
    registry
}

struct MeaningEmbedder;

impl Embedder for MeaningEmbedder {
    fn name(&self) -> &str {
        "manual-test"
    }
    fn identity(&self) -> &str {
        "manual-test"
    }
    fn dim(&self) -> usize {
        2
    }
    fn embed(&self, texts: &[String]) -> Result<Vec<Vec<f32>>, MemoryError> {
        Ok(texts
            .iter()
            .map(|text| {
                if text.contains("terminate membership") || text.contains("S-REFUND") {
                    vec![1.0, 0.0]
                } else {
                    vec![0.0, 1.0]
                }
            })
            .collect())
    }
}

#[tokio::test]
async fn records_save_search_update_and_persist() {
    let dir = tempdir().unwrap();
    let registry = record_registry(dir.path());
    let created = call(
        &registry,
        "record",
        json!({
            "action": "set_save", "set": "contacts",
            "description": "People who write on WhatsApp", "tags": ["lead", "student", "archived"]
        }),
    )
    .await
    .unwrap();
    assert_eq!(created["ok"], json!(true));
    let saved = call(&registry, "record", json!({
        "action": "save", "set": "contacts", "identifier": "+56911112222", "platform": "whatsapp",
        "title": "Ana", "content": "# Ana\n\nPrefers mornings.",
        "context": "- 02-12-2026 10:00 — waiting for budget approval.", "tags": ["lead"]
    })).await.unwrap();
    assert_eq!(saved["ok"], json!(true));
    let got = call(
        &registry,
        "record",
        json!({"action": "get", "ref": "contacts/+56911112222"}),
    )
    .await
    .unwrap();
    assert_eq!(got["record"]["ref"], "contacts/+56911112222");
    assert_eq!(got["record"]["platform"], "whatsapp");
    assert_eq!(got["record"]["tags"], json!(["lead"]));
    assert_eq!(got["record"]["links"], json!([]));
    assert_eq!(got["record"]["todos"], json!([]));
    assert!(
        got["record"]["content"]
            .as_str()
            .unwrap()
            .contains("mornings")
    );

    for id in ["+56922223333", "+56933334444"] {
        call(
            &registry,
            "record",
            json!({"action": "save", "set": "contacts", "identifier": id, "title": id}),
        )
        .await
        .unwrap();
    }
    let page = call(
        &registry,
        "record",
        json!({"action": "search", "set": "contacts", "limit": 2}),
    )
    .await
    .unwrap();
    assert_eq!(
        (
            page["total"].as_i64(),
            page["records"].as_array().unwrap().len()
        ),
        (Some(3), 2)
    );
    assert_eq!(page["nextOffset"], 2);
    let by_text = call(
        &registry,
        "record",
        json!({"action": "search", "q": "mornings"}),
    )
    .await
    .unwrap();
    assert_eq!(
        (
            by_text["total"].as_i64(),
            by_text["records"][0]["ref"].as_str()
        ),
        (Some(1), Some("contacts/+56911112222"))
    );

    let before = got["record"].clone();
    call(
        &registry,
        "record",
        json!({"action": "save", "ref": "contacts/+56911112222", "tags": ["lead", "archived"]}),
    )
    .await
    .unwrap();
    let archived = call(
        &registry,
        "record",
        json!({"action": "search", "tag": "archived"}),
    )
    .await
    .unwrap();
    assert_eq!(archived["total"], 1);
    assert_eq!(archived["records"][0]["tags"], json!(["archived", "lead"]));
    let stale = err_json(
        call(
            &registry,
            "record",
            json!({
                "action": "save", "ref": "contacts/+56911112222", "title": "Ana P.",
                "expectedUpdatedAt": before["updatedAt"]
            }),
        )
        .await
        .unwrap(),
    );
    assert!(stale.contains("changed since"));
    let stale_again = err_json(
        call(
            &registry,
            "record",
            json!({
                "action": "save", "ref": "contacts/+56911112222",
                "context": "- 03-12-2026 09:00 — approved the budget; still to schedule.",
                "expectedUpdatedAt": saved["record"]["updatedAt"]
            }),
        )
        .await
        .unwrap(),
    );
    assert!(stale_again.contains("changed since"));

    let current = call(
        &registry,
        "record",
        json!({"action": "get", "ref": "contacts/+56911112222"}),
    )
    .await
    .unwrap();
    let updated = call(
        &registry,
        "record",
        json!({
            "action": "save", "ref": "contacts/+56911112222",
            "context": "- 03-12-2026 09:00 — approved the budget; still to schedule.",
            "expectedUpdatedAt": current["record"]["updatedAt"]
        }),
    )
    .await
    .unwrap();
    assert_eq!(updated["ok"], json!(true));
    assert!(
        updated["record"]["context"]
            .as_str()
            .unwrap()
            .contains("approved")
    );

    let rejected = err_json(
        call(
            &registry,
            "record",
            json!({
                "action": "set_save", "set": "contacts",
                "description": "Text that must not stay", "tags": ["student"]
            }),
        )
        .await
        .unwrap(),
    );
    assert!(rejected.contains("in use by a record"));
    let set = call(&registry, "record", json!({"action": "set_list"}))
        .await
        .unwrap();
    assert_eq!(
        set["sets"][0]["description"],
        "People who write on WhatsApp"
    );
    assert_eq!(
        set["sets"][0]["tags"],
        json!(["archived", "lead", "student"])
    );

    with_db(dir.path(), |db| {
        db.execute(
            "UPDATE records SET updated_at = 'not-a-date' WHERE identifier = ?1",
            ["+56911112222"],
        )?;
        Ok(())
    })
    .unwrap();
    let recovered = call(
        &registry,
        "record",
        json!({
            "action": "save", "ref": "contacts/+56911112222", "title": "Ana recovered"
        }),
    )
    .await
    .unwrap();
    assert_eq!(recovered["ok"], json!(true));
    assert_eq!(recovered["record"]["title"], "Ana recovered");

    let reopened = record_registry(dir.path());
    let persisted = call(
        &reopened,
        "record",
        json!({"action": "get", "ref": "contacts/+56911112222"}),
    )
    .await
    .unwrap();
    assert_eq!(persisted["record"]["title"], "Ana recovered");
    assert_eq!(persisted["record"]["tags"], json!(["archived", "lead"]));
}

#[tokio::test]
async fn records_move_link_and_reject_invalid_changes() {
    let dir = tempdir().unwrap();
    let registry = record_registry(dir.path());
    call(
        &registry,
        "record",
        json!({"action": "set_save", "set": "contacts", "tags": ["lead"]}),
    )
    .await
    .unwrap();
    call(
        &registry,
        "record",
        json!({"action": "set_save", "set": "email", "tags": ["lead"]}),
    )
    .await
    .unwrap();
    call(
        &registry,
        "record",
        json!({"action": "save", "set": "contacts", "identifier": "+56911112222", "title": "Ana"}),
    )
    .await
    .unwrap();
    let bad = err_json(call(&registry, "record", json!({
        "action": "save", "set": "contacts", "identifier": "+56999999999", "title": "Other", "tags": ["invented"]
    })).await.unwrap());
    assert!(bad.contains("not in this set"));
    let duplicate = err_json(call(&registry, "record", json!({
        "action": "save", "set": "email", "identifier": "+56911112222", "title": "Ana by email"
    })).await.unwrap());
    assert!(duplicate.contains("already belongs to contacts"));

    let moved = call(
        &registry,
        "record",
        json!({"action": "save", "ref": "contacts/+56911112222", "set": "email"}),
    )
    .await
    .unwrap();
    assert_eq!(
        (
            moved["record"]["ref"].as_str(),
            moved["record"]["set"].as_str()
        ),
        (Some("email/+56911112222"), Some("email"))
    );
    let gone = err_json(
        call(
            &registry,
            "record",
            json!({"action": "get", "ref": "contacts/+56911112222"}),
        )
        .await
        .unwrap(),
    );
    assert!(gone.contains("not found"));
    let rename = err_json(
        call(
            &registry,
            "record",
            json!({
                "action": "save", "ref": "email/+56911112222", "identifier": "other"
            }),
        )
        .await
        .unwrap(),
    );
    assert!(rename.contains("cannot change its identifier"));

    call(
        &registry,
        "record",
        json!({
            "action": "save", "set": "email", "identifier": "ana@example.com",
            "platform": "email", "title": "Ana (email)", "content": "# Ana\n\nHer email."
        }),
    )
    .await
    .unwrap();
    let linked = call(&registry, "record", json!({
        "action": "link", "ref": "email/+56911112222", "to": "email/ana@example.com", "type": "same person"
    })).await.unwrap();
    assert_eq!(linked["ok"], json!(true));
    let phone = call(
        &registry,
        "record",
        json!({"action": "get", "ref": "email/+56911112222"}),
    )
    .await
    .unwrap();
    let mail = call(
        &registry,
        "record",
        json!({"action": "get", "ref": "email/ana@example.com"}),
    )
    .await
    .unwrap();
    assert_eq!(phone["record"]["links"][0]["direction"], "to");
    assert_eq!(
        phone["record"]["links"][0]["record"]["ref"],
        "email/ana@example.com"
    );
    assert_eq!(mail["record"]["links"][0]["direction"], "from");
    let raw = call(
        &registry,
        "record",
        json!({"action": "get", "ref": "email/+56911112222", "raw": true}),
    )
    .await
    .unwrap();
    assert_eq!(
        (
            raw["record"]["links"].clone(),
            raw["record"]["todos"].clone()
        ),
        (json!([]), json!([]))
    );
    let unlinked = call(&registry, "record", json!({
        "action": "unlink", "ref": "email/+56911112222", "to": "email/ana@example.com", "type": "same person"
    })).await.unwrap();
    assert_eq!(
        (unlinked["ok"].as_bool(), unlinked["removed"].as_bool()),
        (Some(true), Some(true))
    );
    let missing = err_json(
        call(&registry, "record", json!({"action": "link", "ref": "x/y"}))
            .await
            .unwrap(),
    );
    assert_eq!(missing, "link needs ref, to and type");
    let unknown = err_json(
        call(&registry, "record", json!({"action": "explode"}))
            .await
            .unwrap(),
    );
    assert_eq!(unknown, "unrecognized action: explode");

    let definitions = registry.definitions(None);
    let record = definitions
        .iter()
        .find(|item| item.function.name == "record")
        .unwrap();
    assert_eq!(
        record.function.parameters["properties"]["action"]["enum"][0],
        "set_save"
    );
    assert!(record.function.parameters["properties"]["expectedUpdatedAt"].is_object());
}

#[test]
fn manual_search_ranks_exact_keyword_regex_and_semantic() {
    let dir = tempdir().unwrap();
    let empty = manual_search(
        dir.path(),
        None,
        &search_inputs(&json!({"keyword": ["anything"]})).unwrap(),
    )
    .unwrap();
    assert!(empty.is_empty());

    save_doc(dir.path(), &policy_doc()).unwrap();
    save_doc(dir.path(), &situation_doc()).unwrap();
    assert_eq!(load_docs(dir.path()).unwrap().len(), 2);

    let found = manual_search(
        dir.path(),
        None,
        &search_inputs(&json!({
            "semantic": ["unused classes"], "keyword": ["money>refunds", "unused classes"]
        }))
        .unwrap(),
    )
    .unwrap();
    assert_eq!(found[0].id, "S-REFUND");
    assert!(found[0].does_not_cover.contains("S-PAYMENT"));
    assert_eq!(found.iter().filter(|card| card.id == "S-REFUND").count(), 1);

    let excluded = manual_search(
        dir.path(),
        None,
        &search_inputs(&json!({"keyword": ["S-PAYMENT"]})).unwrap(),
    )
    .unwrap();
    assert!(excluded.is_empty());
    let pattern = manual_search(
        dir.path(),
        None,
        &search_inputs(&json!({"regex": "MINUS\\s+one"})).unwrap(),
    )
    .unwrap();
    assert_eq!(
        pattern
            .iter()
            .map(|card| card.id.as_str())
            .collect::<Vec<_>>(),
        ["P-PRICE"]
    );
    let strict = manual_search(
        dir.path(),
        None,
        &search_inputs(&json!({"regex": "MINUS\\s+one", "ignoreCase": false})).unwrap(),
    )
    .unwrap();
    assert!(strict.is_empty());

    let by_meaning = manual_search(
        dir.path(),
        Some(&MeaningEmbedder),
        &search_inputs(&json!({"semantic": ["terminate membership"], "topK": 1})).unwrap(),
    )
    .unwrap();
    assert_eq!(by_meaning[0].id, "S-REFUND");
    let exact = manual_search(
        dir.path(),
        None,
        &SearchInput {
            keyword: vec!["money>refunds".into()],
            top_k: 10,
            ..SearchInput::default()
        },
    )
    .unwrap();
    assert_eq!(exact[0].id, "S-REFUND");
}

#[tokio::test]
async fn manual_tools_manage_the_tree_and_refuse_corruption() {
    let dir = tempdir().unwrap();
    let ctx = ManualContext::new(dir.path());
    let mut registry = ToolRegistry::new();
    register_manual_tools(&mut registry, &ctx).unwrap();
    let names = registry.names();
    assert!(names.contains(&"manual".to_owned()) && names.contains(&"manual_search".to_owned()));

    let policy = json!({
        "action": "write", "id": "P-PRICE", "route": "money > prices", "kind": "info",
        "body": "A class is refunded at the price per class, minus one class."
    });
    assert_eq!(
        call(&registry, "manual", policy).await.unwrap()["version"],
        1
    );
    let situation = json!({
        "id": "S-REFUND", "route": "money > refunds", "kind": "situation",
        "covers": "the member leaves the plan and asks for the unused classes back",
        "doesNotCover": "a payment that does not appear in the system: that is S-PAYMENT",
        "requires": ["P-PRICE"],
        "body": "1. Confirm the member is leaving.\n2. Count the unused classes and refund at the price per class."
    });
    assert_eq!(
        call(&registry, "manual_write", situation.clone())
            .await
            .unwrap()["version"],
        1
    );

    let root = call(&registry, "manual", json!({"action": "list"}))
        .await
        .unwrap();
    assert_eq!(root["folders"][0]["path"], "money");
    let folder = call(&registry, "manual_list", json!({"path": "money"}))
        .await
        .unwrap();
    assert_eq!(folder["documents"][0]["id"], "P-PRICE");
    assert_eq!(folder["documents"][1]["id"], "S-REFUND");
    assert!(
        folder["documents"][1]["covers"]
            .as_str()
            .unwrap()
            .contains("unused classes back")
    );
    assert!(
        err_text(call(&registry, "manual_list", json!({"path": "nowhere"})).await)
            .contains("nothing in the manual at nowhere")
    );

    let found = call(&registry, "manual", json!({
        "action": "search", "semantic": ["unused classes"], "keyword": ["money>refunds", "unused classes"]
    })).await.unwrap();
    assert_eq!(found["results"][0]["id"], "S-REFUND");
    assert!(
        found["results"][0]["doesNotCover"]
            .as_str()
            .unwrap()
            .contains("S-PAYMENT")
    );
    let excluded = call(
        &registry,
        "manual_search",
        json!({"keyword": ["S-PAYMENT"]}),
    )
    .await
    .unwrap();
    assert_eq!(excluded["results"], json!([]));
    let pattern = call(&registry, "manual_search", json!({"regex": "MINUS\\s+one"}))
        .await
        .unwrap();
    assert_eq!(
        (
            pattern["results"][0]["id"].as_str(),
            pattern["results"].as_array().unwrap().len()
        ),
        (Some("P-PRICE"), 1)
    );

    let read = call(&registry, "manual_read", json!({"id": "S-REFUND"}))
        .await
        .unwrap();
    assert_eq!(read["complete"], json!(true));
    assert_eq!(read["documents"], json!(["S-REFUND", "P-PRICE"]));
    assert!(read["text"].as_str().unwrap().contains("minus one class"));
    let raw = call(
        &registry,
        "manual",
        json!({"action": "read", "id": "S-REFUND", "raw": true}),
    )
    .await
    .unwrap();
    assert_eq!(raw["version"], 1);
    assert!(
        raw["body"]
            .as_str()
            .unwrap()
            .contains("Count the unused classes")
    );

    let expanded = err_text(call(&registry, "manual_write", json!({
        "id": "S-REFUND", "route": "money > refunds", "kind": "situation",
        "covers": situation["covers"], "requires": ["P-PRICE"], "body": read["text"], "version": 1
    })).await);
    assert!(expanded.contains("refused:") && expanded.contains("expanded text"));
    let dropped = err_text(
        call(
            &registry,
            "manual_write",
            json!({
                "id": "S-REFUND", "route": "money > refunds", "kind": "situation",
                "covers": situation["covers"], "requires": [], "body": "short", "version": 1
            }),
        )
        .await,
    );
    assert!(dropped.contains("drops requirements: P-PRICE"));
    let stale = err_text(call(&registry, "manual_write", json!({
        "id": "S-REFUND", "route": "money > refunds", "kind": "situation",
        "covers": situation["covers"], "requires": ["P-PRICE"], "body": "short", "version": 7
    })).await);
    assert!(stale.contains("stale version"));
    let conflict = err_text(
        call(
            &registry,
            "manual_write",
            json!({
                "id": "s-refund", "route": "money > refunds", "body": "short", "version": 1
            }),
        )
        .await,
    );
    assert!(conflict.contains("document ID conflicts with S-REFUND"));
    let cycle = err_text(
        call(
            &registry,
            "manual_write",
            json!({
                "id": "P-PRICE", "route": "money > prices", "body": "now it needs the other one",
                "requires": ["S-REFUND"], "version": 1
            }),
        )
        .await,
    );
    assert!(cycle.contains("creates a cycle"));
    assert!(
        err_text(
            call(
                &registry,
                "manual_write",
                json!({
                    "id": "S-BARE", "route": "money > bare", "kind": "situation", "body": "no card"
                })
            )
            .await
        )
        .contains("needs covers")
    );
    assert!(
        err_text(
            call(
                &registry,
                "manual_write",
                json!({
                    "id": "S-BARE", "route": "onlyone", "body": "x"
                })
            )
            .await
        )
        .contains("category > name")
    );

    assert!(
        err_text(call(&registry, "manual_delete", json!({"id": "P-PRICE"})).await)
            .contains("refused: S-REFUND still require P-PRICE")
    );
    call(
        &registry,
        "manual_move",
        json!({"id": "P-PRICE", "route": "money > policies > prices"}),
    )
    .await
    .unwrap();
    let moved = call(&registry, "manual_read", json!({"id": "S-REFUND"}))
        .await
        .unwrap();
    assert_eq!(moved["complete"], json!(true));
    assert!(moved["text"].as_str().unwrap().contains("minus one class"));
    let mut updated = situation.clone();
    updated["requires"] = json!([]);
    updated["version"] = json!(1);
    updated["allowDrop"] = json!(["P-PRICE"]);
    updated["body"] = json!("Refund without the price note.");
    assert_eq!(
        call(&registry, "manual_write", updated).await.unwrap()["version"],
        2
    );
    assert_eq!(
        call(
            &registry,
            "manual",
            json!({"action": "delete", "id": "P-PRICE"})
        )
        .await
        .unwrap()["deleted"],
        "P-PRICE"
    );
    assert!(
        err_text(call(&registry, "manual_read", json!({"id": "P-PRICE"})).await)
            .contains("no document P-PRICE")
    );
    assert!(
        err_text(call(&registry, "manual", json!({"action": "explode"})).await)
            .contains("unknown action: explode")
    );

    let definitions = registry.definitions(None);
    let wrapper = definitions
        .iter()
        .find(|item| item.function.name == "manual")
        .unwrap();
    assert_eq!(wrapper.function.parameters["required"], json!(["action"]));
    let search = definitions
        .iter()
        .find(|item| item.function.name == "manual_search")
        .unwrap();
    assert!(search.function.parameters["properties"]["keyword"].is_object());
}

#[tokio::test]
async fn manual_persists_across_reload_and_tolerates_line_and_byte_damage() {
    let dir = tempdir().unwrap();
    save_doc(dir.path(), &policy_doc()).unwrap();
    save_doc(dir.path(), &situation_doc()).unwrap();
    assert_eq!(
        manual_dir(dir.path()),
        dir.path().join("manual").join("docs")
    );

    let file = manual_dir(dir.path()).join("s-refund.md");
    let original = fs::read_to_string(&file).unwrap();
    let price_original = fs::read_to_string(manual_dir(dir.path()).join("p-price.md")).unwrap();
    let damaged = format!(
        "\u{feff}{}",
        original
            .replace('\n', "\r\n")
            .replacen("---\r\n", "---\r\nunknown line ignoring\r\n", 1)
    );
    fs::write(&file, damaged).unwrap();

    let ctx = ManualContext::new(dir.path());
    let mut registry = ToolRegistry::new();
    register_manual_tools(&mut registry, &ctx).unwrap();
    let raw = call(
        &registry,
        "manual_read",
        json!({"id": "S-REFUND", "raw": true}),
    )
    .await
    .unwrap();
    assert_eq!(raw["version"], 1);
    assert!(
        raw["body"]
            .as_str()
            .unwrap()
            .contains("Count the unused classes")
    );
    assert_eq!(raw["requires"], json!(["P-PRICE"]));

    let reopened = ManualContext::new(dir.path());
    let mut second = ToolRegistry::new();
    register_manual_tools(&mut second, &reopened).unwrap();
    let listed = call(&second, "manual_list", json!({"path": "money"}))
        .await
        .unwrap();
    assert_eq!(listed["documents"].as_array().unwrap().len(), 2);

    let mut bytes = price_original.into_bytes();
    bytes.extend_from_slice(&[0xff, 0xfe]);
    fs::write(manual_dir(dir.path()).join("p-price.md"), bytes).unwrap();
    let damaged_doc = call(
        &second,
        "manual_read",
        json!({"id": "P-PRICE", "raw": true}),
    )
    .await
    .unwrap();
    assert!(
        damaged_doc["body"]
            .as_str()
            .unwrap()
            .contains("minus one class")
    );
    assert!(parse_doc("no front matter", "broken.md").is_err());
}
