// Policy: nothing needs approval until the person says so, a deny rule blocks, a fill always
// asks, and an approval nobody can give is a denial rather than a silent yes.
use std::collections::BTreeMap;
use std::sync::Arc;

use kou::tools::{
    ActionRule, ApprovalAnswer, ApprovalRequest, Approver, McpAccess, PermissionMode, Policy,
    PolicyOptions, Tool, ToolError, ToolOutput, ToolRegistry, ToolRule,
};
use kou_protocol::ApprovalReasonCode;
use serde_json::json;

fn policy(tool_rules: BTreeMap<String, ToolRule>, exec_ask: &[&str], exec_deny: &[&str]) -> Policy {
    Policy::new(PolicyOptions {
        tool_rules,
        exec_ask: exec_ask.iter().map(|rule| (*rule).to_owned()).collect(),
        exec_deny: exec_deny.iter().map(|rule| (*rule).to_owned()).collect(),
    })
}

#[test]
fn without_rules_every_tool_is_allowed_with_no_approval() {
    let policy = policy(BTreeMap::new(), &[], &[]);
    let verdict = policy.check("bash", Some(&json!({"command": "ls"})));
    assert_eq!(verdict.mode, PermissionMode::Auto);
    assert!(verdict.allowed());
}

#[test]
fn a_whole_tool_rule_asks_or_blocks_every_action() {
    let mut rules = BTreeMap::new();
    rules.insert("browser".to_owned(), ToolRule::Whole(ActionRule::Ask));
    rules.insert("computer".to_owned(), ToolRule::Whole(ActionRule::Deny));
    let policy = policy(rules, &[], &[]);

    let ask = policy.check("browser", Some(&json!({"action": "navigate"})));
    assert_eq!(ask.mode, PermissionMode::Ask);
    assert_eq!(ask.reason_code, Some(ApprovalReasonCode::ToolAsk));

    let denied = policy.check("computer", None);
    assert_eq!(denied.mode, PermissionMode::Blocked);
    assert!(!denied.allowed());
}

#[test]
fn a_specific_action_wins_over_the_star_default() {
    let mut rules = BTreeMap::new();
    rules.insert(
        "browser".to_owned(),
        ToolRule::Actions(BTreeMap::from([
            ("*".to_owned(), ActionRule::Deny),
            ("navigate".to_owned(), ActionRule::Auto),
        ])),
    );
    let policy = policy(rules, &[], &[]);
    assert_eq!(
        policy
            .check("browser", Some(&json!({"action": "navigate"})))
            .mode,
        PermissionMode::Auto
    );
    assert_eq!(
        policy
            .check("browser", Some(&json!({"action": "click"})))
            .mode,
        PermissionMode::Blocked
    );
}

#[test]
fn a_command_rule_matches_the_whole_command_including_chains() {
    let policy = policy(BTreeMap::new(), &["rm *"], &["curl *"]);
    let denied = policy.check(
        "bash",
        Some(&json!({"command": "CURL https://example.test"})),
    );
    assert_eq!(denied.mode, PermissionMode::Blocked);
    assert_eq!(denied.reason, "command matches deny rule \"curl *\"");

    let asked = policy.check("bash", Some(&json!({"command": "ls && rm -rf build"})));
    assert_eq!(asked.mode, PermissionMode::Ask);
    assert_eq!(asked.reason_code, Some(ApprovalReasonCode::CommandAsk));

    let allowed = policy.check("bash", Some(&json!({"command": "ls -la"})));
    assert_eq!(allowed.mode, PermissionMode::Auto);
}

#[test]
fn filling_a_saved_credential_always_asks_and_a_card_says_so() {
    let policy = policy(BTreeMap::new(), &[], &[]);
    let login = policy.check("vault", Some(&json!({"action": "fill", "type": "login"})));
    assert_eq!(login.mode, PermissionMode::Ask);
    assert_eq!(login.reason_code, Some(ApprovalReasonCode::VaultLogin));

    let card = policy.check("vault", Some(&json!({"action": "fill", "type": "card"})));
    assert_eq!(card.reason_code, Some(ApprovalReasonCode::VaultCard));

    let read = policy.check("vault", Some(&json!({"action": "list"})));
    assert_eq!(read.mode, PermissionMode::Auto);
}

#[test]
fn a_read_only_mcp_server_blocks_what_is_not_marked_read_only() {
    let policy = policy(BTreeMap::new(), &[], &[]).with_mcp_access(
        "notes",
        McpAccess {
            read_only: true,
            ask: false,
            tools: BTreeMap::new(),
            invalid: None,
        },
    );
    let read = policy.check(
        "mcp",
        Some(&json!({"server": "notes", "tool": "search", "readOnly": true})),
    );
    assert_eq!(read.mode, PermissionMode::Auto);

    let write = policy.check("mcp", Some(&json!({"server": "notes", "tool": "delete"})));
    assert_eq!(write.mode, PermissionMode::Blocked);
    assert!(write.reason.contains("read-only"));
}

#[test]
fn an_unreadable_manifest_blocks_its_server() {
    let policy = policy(BTreeMap::new(), &[], &[]).with_mcp_access(
        "broken",
        McpAccess {
            invalid: Some("invalid manifest".to_owned()),
            ..McpAccess::default()
        },
    );
    let verdict = policy.check("mcp", Some(&json!({"server": "broken", "tool": "search"})));
    assert_eq!(verdict.mode, PermissionMode::Blocked);
    assert!(verdict.reason.contains("invalid manifest"));
}

#[test]
fn a_legacy_per_operation_rule_still_applies_and_the_stricter_wins() {
    let mut rules = BTreeMap::new();
    rules.insert("memory_write".to_owned(), ToolRule::Whole(ActionRule::Deny));
    let policy = policy(rules, &[], &[]);
    let verdict = policy.check("memory", Some(&json!({"action": "write"})));
    assert_eq!(verdict.mode, PermissionMode::Blocked);
}

#[test]
fn an_approval_nobody_can_give_is_a_denial() {
    let mut rules = BTreeMap::new();
    rules.insert("echo".to_owned(), ToolRule::Whole(ActionRule::Ask));
    let policy = policy(rules, &[], &[]);
    let registry = registry_with_echo();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap();
    let outcome = runtime.block_on(registry.run(&policy, None, "echo", json!({"text": "hi"})));
    assert!(outcome.is_err());
    assert!(
        outcome
            .unwrap_err()
            .to_string()
            .contains("No approver was available")
    );
}

struct Echo;

impl Tool for Echo {
    fn name(&self) -> &str {
        "echo"
    }

    fn description(&self) -> String {
        "Echoes its text".to_owned()
    }

    fn parameters(&self) -> serde_json::Value {
        json!({"type": "object", "properties": {"text": {"type": "string"}}})
    }

    fn run<'a>(
        &'a self,
        args: serde_json::Value,
    ) -> futures_util::future::BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let text = args
                .get("text")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            Ok(ToolOutput::text(text))
        })
    }
}

struct Yes;

impl Approver for Yes {
    fn ask<'a>(
        &'a self,
        _request: &'a ApprovalRequest,
    ) -> futures_util::future::BoxFuture<'a, ApprovalAnswer> {
        Box::pin(async { ApprovalAnswer::Once })
    }
}

fn registry_with_echo() -> ToolRegistry {
    let mut registry = ToolRegistry::new();
    registry.register(Arc::new(Echo)).unwrap();
    registry
}

#[test]
fn an_approval_the_person_gives_lets_the_call_run() {
    let mut rules = BTreeMap::new();
    rules.insert("echo".to_owned(), ToolRule::Whole(ActionRule::Ask));
    let policy = policy(rules, &[], &[]);
    let registry = registry_with_echo();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap();
    let output = runtime
        .block_on(registry.run(&policy, Some(&Yes), "echo", json!({"text": "done"})))
        .unwrap();
    assert_eq!(output.content, "done");
}

struct Slow(std::time::Duration);

impl Approver for Slow {
    fn ask<'a>(
        &'a self,
        _request: &'a ApprovalRequest,
    ) -> futures_util::future::BoxFuture<'a, ApprovalAnswer> {
        Box::pin(async {
            tokio::time::sleep(self.0).await;
            ApprovalAnswer::Once
        })
    }
}

struct Sleeper;

impl Tool for Sleeper {
    fn name(&self) -> &str {
        "sleeper"
    }

    fn description(&self) -> String {
        "Sleeps".to_owned()
    }

    fn parameters(&self) -> serde_json::Value {
        json!({"type": "object"})
    }

    fn run<'a>(
        &'a self,
        _args: serde_json::Value,
    ) -> futures_util::future::BoxFuture<'a, Result<ToolOutput, kou::tools::ToolError>> {
        Box::pin(async {
            tokio::time::sleep(std::time::Duration::from_secs(5)).await;
            Ok(ToolOutput::text("late"))
        })
    }
}

#[tokio::test]
async fn the_time_a_person_takes_to_answer_does_not_count_against_the_tool() {
    let rules = BTreeMap::from([("echo".to_owned(), ToolRule::Whole(ActionRule::Ask))]);
    let policy = policy(rules, &[], &[]);
    let mut registry = registry_with_echo();
    registry.register(Arc::new(Sleeper)).unwrap();
    let slow = Slow(std::time::Duration::from_millis(600));
    let output = registry
        .run_within(200, &policy, Some(&slow), "echo", json!({"text": "done"}))
        .await
        .unwrap();
    assert_eq!(output.content, "done");
    let cut = registry
        .run_within(200, &policy, None, "sleeper", json!({}))
        .await
        .unwrap_err();
    assert!(cut.to_string().contains("200 ms per-operation limit"));
}

#[tokio::test]
async fn every_decision_is_recorded_and_a_changed_rule_reaches_every_copy() {
    let dir = tempfile::tempdir().unwrap();
    let policy = policy(BTreeMap::new(), &[], &[]);
    let copy = policy.clone();
    let mut registry = registry_with_echo();
    registry.set_data_dir(dir.path());
    let run = |text: &'static str| registry.run(&copy, None, "echo", json!({"text": text}));
    run("first").await.unwrap();
    policy.update_rules(kou::tools::PolicyOptions {
        tool_rules: BTreeMap::from([("echo".to_owned(), ToolRule::Whole(ActionRule::Deny))]),
        ..Default::default()
    });
    let denied = run("second").await.unwrap_err().to_string();
    assert!(
        denied.contains("This action cannot be approved"),
        "{denied}"
    );
    let day = std::fs::read_dir(dir.path().join("events"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap();
    let decisions: Vec<serde_json::Value> = std::fs::read_to_string(day.path())
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str::<serde_json::Value>(line).unwrap()["decision"].clone())
        .collect();
    assert_eq!(decisions, [json!("allow"), json!("deny")]);
}

#[test]
fn the_definition_sent_to_the_provider_carries_the_schema() {
    let registry = registry_with_echo();
    let definitions = registry.definitions(None);
    assert_eq!(definitions.len(), 1);
    assert_eq!(definitions[0].function.name, "echo");
    assert_eq!(definitions[0].function.parameters["type"], "object");
    assert_eq!(definitions[0].kind, "function");
}

#[test]
fn an_unknown_rule_shape_is_not_normalized_into_something_permissive() {
    assert!(kou::tools::normalize_tool_rule(&json!("sometimes")).is_none());
    assert!(kou::tools::normalize_tool_rule(&json!({"run": "sometimes"})).is_none());
    assert!(kou::tools::normalize_tool_rule(&json!("ask")).is_some());
    let normalized = kou::tools::normalize_tool_rule(&json!({"*": "ask", "read": "auto"})).unwrap();
    match normalized {
        ToolRule::Actions(map) => {
            assert_eq!(map.get("*"), Some(&ActionRule::Ask));
            assert_eq!(map.get("read"), Some(&ActionRule::Auto));
        }
        other => panic!("unexpected rule: {other:?}"),
    }
}
