// Final tool parity: vault fill through a fake browser session, the skill tool, and the
// registration surface with clear errors when infrastructure is absent.
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use futures_util::future::BoxFuture;
use kou::codemode::{CodemodeOptions, CodemodeTool};
use kou::llm::decision_model::{DecisionAnswer, DecisionRequest};
use kou::manual::{ManualContext, create_manual_tool};
use kou::mcp::{McpDispatchTool, McpManager};
use kou::record::RecordTool;
use kou::subagents::lifecycle::{FnRunner, TurnRunner, WorkerReply};
use kou::subagents::{DelegateRuntime, DelegateTaskTool};
use kou::tools::browser::backend::{
    ActTarget, BoxFuture as BrowserFuture, BrowserDriver, DialogSeen, DialogSpec, DriverResult,
    NavResult, PageDriver, ScreenshotRequest,
};
use kou::tools::browser::{BrowserSession, BrowserTool, ConnectFn};
use kou::tools::classify::{Classifier, ClassifyTool};
use kou::tools::computer::{ComputerController, ComputerTool};
use kou::tools::context::{GateContext, PreApprovalRequest, PreApprover};
use kou::tools::process::{ProcessManageTool, ProcessRegistry};
use kou::tools::skill::{SKILL_TOOL, SkillTool};
use kou::tools::{
    ActionRule, ApprovalAnswer, CallOutcome, CallTool, ClarifyTool, Policy, PolicyOptions,
    StartCall, Tool, ToolError, ToolRegistry, ToolRule, VaultTool, WidgetTool, extra_tools,
    register_all, register_extra_tools,
};
use kou::vault::crypto::ScryptParams;
use kou::vault::{
    NewCredential, RawField, SelectOption, add_credential, create_pin_with_params, lock_vault,
    vault_file,
};
use serde_json::{Value, json};
use tempfile::tempdir;

const PIN: &str = "123456";
const TEST_SCRYPT: ScryptParams = ScryptParams {
    n: 1_024,
    r: 8,
    p: 1,
};

fn login_field(name: &str, kind: &str) -> RawField {
    RawField {
        selector: format!("#{name}"),
        name: name.to_owned(),
        input_type: kind.to_owned(),
        ..RawField::default()
    }
}

fn select_field(name: &str, options: &[(&str, &str)]) -> RawField {
    RawField {
        selector: format!("#{name}"),
        tag: "select".to_owned(),
        input_type: String::new(),
        name: name.to_owned(),
        options: options
            .iter()
            .map(|(value, label)| SelectOption {
                value: (*value).to_owned(),
                label: (*label).to_owned(),
            })
            .collect(),
        ..RawField::default()
    }
}

#[derive(Default)]
struct FakePageState {
    url: String,
    fields: Vec<RawField>,
    writes: Vec<(usize, String, String)>,
    selects: Vec<(usize, String, String)>,
}

struct FakePage {
    state: Mutex<FakePageState>,
}

impl FakePage {
    fn new(url: &str, fields: Vec<RawField>) -> Arc<Self> {
        Arc::new(FakePage {
            state: Mutex::new(FakePageState {
                url: url.to_owned(),
                fields,
                ..FakePageState::default()
            }),
        })
    }

    fn writes(&self) -> Vec<(usize, String, String)> {
        self.state.lock().unwrap().writes.clone()
    }

    fn selects(&self) -> Vec<(usize, String, String)> {
        self.state.lock().unwrap().selects.clone()
    }
}

impl PageDriver for FakePage {
    fn url(&self) -> BrowserFuture<'_, String> {
        Box::pin(async { self.state.lock().unwrap().url.clone() })
    }

    fn title(&self) -> BrowserFuture<'_, String> {
        Box::pin(async { "Fake".to_owned() })
    }

    fn goto<'a>(
        &'a self,
        url: &'a str,
        _timeout_ms: u64,
    ) -> BrowserFuture<'a, DriverResult<NavResult>> {
        Box::pin(async move {
            self.state.lock().unwrap().url = url.to_owned();
            Ok(NavResult::default())
        })
    }

    fn close(&self) -> BrowserFuture<'_, ()> {
        Box::pin(async {})
    }

    fn is_closed(&self) -> bool {
        false
    }

    fn set_default_timeout(&self, _timeout_ms: u64) {}

    fn wait_for_load_state<'a>(
        &'a self,
        _state: &'a str,
        _timeout_ms: u64,
    ) -> BrowserFuture<'a, ()> {
        Box::pin(async {})
    }

    fn frame_urls(&self) -> BrowserFuture<'_, Vec<String>> {
        Box::pin(async { vec![self.state.lock().unwrap().url.clone()] })
    }

    fn evaluate_owned(
        &self,
        _frame: usize,
        expression: String,
    ) -> BrowserFuture<'_, DriverResult<Value>> {
        Box::pin(async move {
            if expression.contains("collectRawFields") {
                return Ok(serde_json::to_value(&self.state.lock().unwrap().fields).unwrap());
            }
            Ok(Value::String(String::new()))
        })
    }

    fn go_back(&self) -> BrowserFuture<'_, DriverResult<()>> {
        Box::pin(async { Ok(()) })
    }

    fn click<'a>(
        &'a self,
        _target: &'a ActTarget,
        _dialog: Option<DialogSpec>,
    ) -> BrowserFuture<'a, DriverResult<Option<DialogSeen>>> {
        Box::pin(async { Ok(None) })
    }

    fn fill<'a>(
        &'a self,
        target: &'a ActTarget,
        value: &'a str,
    ) -> BrowserFuture<'a, DriverResult<String>> {
        Box::pin(async move {
            self.state.lock().unwrap().writes.push((
                target.frame,
                target.selector.clone().unwrap_or_default(),
                value.to_owned(),
            ));
            Ok(value.to_owned())
        })
    }

    fn select<'a>(
        &'a self,
        target: &'a ActTarget,
        value: &'a str,
    ) -> BrowserFuture<'a, DriverResult<()>> {
        Box::pin(async move {
            self.state.lock().unwrap().selects.push((
                target.frame,
                target.selector.clone().unwrap_or_default(),
                value.to_owned(),
            ));
            Ok(())
        })
    }

    fn upload<'a>(
        &'a self,
        _target: &'a ActTarget,
        _path: &'a str,
    ) -> BrowserFuture<'a, DriverResult<()>> {
        Box::pin(async { Ok(()) })
    }

    fn hover<'a>(&'a self, _target: &'a ActTarget) -> BrowserFuture<'a, DriverResult<()>> {
        Box::pin(async { Ok(()) })
    }

    fn scroll<'a>(
        &'a self,
        _target: Option<&'a ActTarget>,
        _amount: i64,
    ) -> BrowserFuture<'a, DriverResult<Option<String>>> {
        Box::pin(async { Ok(None) })
    }

    fn wheel(&self, _x: f64, _y: f64, _delta_y: i64) -> BrowserFuture<'_, DriverResult<()>> {
        Box::pin(async { Ok(()) })
    }

    fn press<'a>(&'a self, _key: &'a str) -> BrowserFuture<'a, DriverResult<()>> {
        Box::pin(async { Ok(()) })
    }

    fn screenshot<'a>(
        &'a self,
        _request: &'a ScreenshotRequest,
    ) -> BrowserFuture<'a, DriverResult<Vec<u8>>> {
        Box::pin(async { Ok(Vec::new()) })
    }

    fn selector_exists<'a>(&'a self, _frame: usize, _selector: &'a str) -> BrowserFuture<'a, bool> {
        Box::pin(async { true })
    }

    fn selector_matches<'a>(
        &'a self,
        _frame: usize,
        field_selector: &'a str,
        selector: &'a str,
    ) -> BrowserFuture<'a, bool> {
        Box::pin(async move { field_selector == selector })
    }

    fn input_values(&self, _frame: usize) -> BrowserFuture<'_, Vec<String>> {
        Box::pin(async {
            let writes = self.state.lock().unwrap().writes.clone();
            writes.iter().map(|(_, _, value)| value.clone()).collect()
        })
    }
}

struct FakeBrowser {
    page: Arc<FakePage>,
}

impl BrowserDriver for FakeBrowser {
    fn new_page(&self) -> BrowserFuture<'_, DriverResult<Arc<dyn PageDriver>>> {
        let page: Arc<dyn PageDriver> = self.page.clone();
        Box::pin(async move { Ok(page) })
    }

    fn pages(&self) -> BrowserFuture<'_, Vec<Arc<dyn PageDriver>>> {
        let page: Arc<dyn PageDriver> = self.page.clone();
        Box::pin(async move { vec![page] })
    }

    fn is_connected(&self) -> bool {
        true
    }

    fn close(&self) -> BrowserFuture<'_, ()> {
        Box::pin(async {})
    }
}

fn session_for(page: Arc<FakePage>) -> Arc<BrowserSession> {
    let browser = Arc::new(FakeBrowser { page });
    let connect: ConnectFn = Arc::new(move || {
        let browser = browser.clone();
        Box::pin(async move { Ok(browser as Arc<dyn BrowserDriver>) })
    });
    Arc::new(BrowserSession::with_connect(connect))
}

async fn open_page(session: &BrowserSession, url: &str) {
    session
        .open(url, false, kou::tools::browser::MAIN_RUN)
        .await
        .unwrap();
}

fn create_vault() -> tempfile::TempDir {
    let dir = tempdir().unwrap();
    create_pin_with_params(dir.path(), PIN, &TEST_SCRYPT).unwrap();
    dir
}

fn add_login(dir: &Path, title: &str, domain: &str) -> String {
    add_credential(
        dir,
        NewCredential::Login {
            title: title.to_owned(),
            identifier: "person@example.com".to_owned(),
            domain: domain.to_owned(),
            password: "s3cret-pass".to_owned(),
        },
    )
    .unwrap()
    .id
}

fn add_card(dir: &Path) -> String {
    add_credential(
        dir,
        NewCredential::Card {
            title: "Card".to_owned(),
            number: "4111111111111111".to_owned(),
            cvv: "987".to_owned(),
            month: "6".to_owned(),
            year: "2027".to_owned(),
        },
    )
    .unwrap()
    .id
}

struct TestApprover {
    answer: ApprovalAnswer,
    unlock: Option<(PathBuf, String)>,
    seen: Arc<Mutex<Vec<PreApprovalRequest>>>,
}

impl TestApprover {
    fn new(answer: ApprovalAnswer) -> Self {
        TestApprover {
            answer,
            unlock: None,
            seen: Arc::new(Mutex::new(Vec::new())),
        }
    }

    fn unlocking(dir: &Path, pin: &str) -> Self {
        TestApprover {
            answer: ApprovalAnswer::Once,
            unlock: Some((dir.to_path_buf(), pin.to_owned())),
            seen: Arc::new(Mutex::new(Vec::new())),
        }
    }
}

impl PreApprover for TestApprover {
    fn ask<'a>(&'a self, request: &'a PreApprovalRequest) -> BoxFuture<'a, ApprovalAnswer> {
        self.seen.lock().unwrap().push(request.clone());
        if let Some((dir, pin)) = &self.unlock {
            kou::vault::unlock_vault_with_params(dir, pin, &TEST_SCRYPT).unwrap();
        }
        let answer = self.answer;
        Box::pin(async move { answer })
    }
}

fn approver_gate(dir: &Path, approver: Arc<TestApprover>) -> GateContext {
    GateContext::new(dir, Policy::new(PolicyOptions::default())).with_approver(approver)
}

#[tokio::test]
async fn vault_fill_fills_login_and_card_through_a_fake_browser_session() {
    let dir = create_vault();
    let login = add_login(dir.path(), "Shop", "localhost");
    let page = FakePage::new(
        "http://localhost:3000/native",
        vec![
            login_field("email", "email"),
            login_field("password", "password"),
        ],
    );
    let session = session_for(page.clone());
    open_page(&session, "http://localhost:3000/native").await;
    let approver = Arc::new(TestApprover::new(ApprovalAnswer::Once));
    let tool = VaultTool::new(dir.path())
        .with_browser(session.clone())
        .with_gate(approver_gate(dir.path(), approver.clone()));

    let output = tool
        .run(json!({"action": "fill", "credentialId": login}))
        .await
        .unwrap();
    let value: Value = serde_json::from_str(&output.content).unwrap();
    assert_eq!(value["status"], json!("filled"));
    assert_eq!(value["filled"], json!(["identifier", "password"]));
    assert_eq!(value["missing"], json!([]));
    assert!(
        value["note"]
            .as_str()
            .unwrap()
            .contains("Nothing was submitted")
    );
    assert!(!output.content.contains("person@example.com"));
    assert!(!output.content.contains("s3cret-pass"));
    assert_eq!(
        page.writes()
            .into_iter()
            .map(|(_, selector, value)| (selector, value))
            .collect::<Vec<_>>(),
        vec![
            ("#email".to_owned(), "person@example.com".to_owned()),
            ("#password".to_owned(), "s3cret-pass".to_owned()),
        ]
    );
    {
        let seen = approver.seen.lock().unwrap();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].tool, "vault");
        assert_eq!(seen[0].args["action"], json!("fill"));
        assert_eq!(seen[0].args["type"], json!("login"));
        assert_eq!(seen[0].args["credentialId"], json!(login));
        assert_eq!(seen[0].shown.as_ref().unwrap()["title"], json!("Shop"));
        assert_eq!(seen[0].shown.as_ref().unwrap()["site"], json!("localhost"));
        assert!(!seen[0].args.to_string().contains("person@example.com"));
    }

    let listed = tool.run(json!({"action": "list"})).await.unwrap();
    let listed: Value = serde_json::from_str(&listed.content).unwrap();
    assert_eq!(listed["page"], json!("localhost"));
    assert_eq!(listed["credentials"][0]["id"], json!(login));
    assert_eq!(listed["credentials"][0]["usableHere"], json!(true));

    let card_dir = create_vault();
    let card = add_card(card_dir.path());
    let card_page = FakePage::new(
        "http://localhost:3000/pay",
        vec![
            login_field("cardnumber", "text"),
            select_field("expmonth", &[("5", "May"), ("6", "June")]),
            select_field(
                "expyear",
                &[("2026", "2026"), ("2027", "2027"), ("2028", "2028")],
            ),
            login_field("cvv", "text"),
        ],
    );
    let card_session = session_for(card_page.clone());
    open_page(&card_session, "http://localhost:3000/pay").await;
    let card_approver = Arc::new(TestApprover::new(ApprovalAnswer::Once));
    let card_tool = VaultTool::new(card_dir.path())
        .with_browser(card_session)
        .with_gate(approver_gate(card_dir.path(), card_approver.clone()));
    let output = card_tool
        .run(json!({
            "action": "fill",
            "credentialId": card,
            "purchase": {"amount": 74970, "currency": "CLP", "shop": "Shop"}
        }))
        .await
        .unwrap();
    let value: Value = serde_json::from_str(&output.content).unwrap();
    assert_eq!(value["status"], json!("filled"));
    assert_eq!(
        value["filled"],
        json!(["card-number", "card-expiry", "card-cvv"])
    );
    assert!(!output.content.contains("4111111111111111"));
    assert!(!output.content.contains("987"));
    assert_eq!(
        card_page
            .writes()
            .into_iter()
            .map(|(_, selector, value)| (selector, value))
            .collect::<Vec<_>>(),
        vec![
            ("#cardnumber".to_owned(), "4111111111111111".to_owned()),
            ("#cvv".to_owned(), "987".to_owned()),
        ]
    );
    assert_eq!(
        card_page
            .selects()
            .into_iter()
            .map(|(_, selector, value)| (selector, value))
            .collect::<Vec<_>>(),
        vec![
            ("#expmonth".to_owned(), "6".to_owned()),
            ("#expyear".to_owned(), "2027".to_owned()),
        ]
    );
    {
        let seen = card_approver.seen.lock().unwrap();
        assert_eq!(seen[0].args["requiresDeviceSignature"], json!(true));
        assert_eq!(seen[0].args["site"], json!("localhost"));
        assert_eq!(seen[0].shown.as_ref().unwrap()["title"], json!("Card"));
    }
}

#[tokio::test]
async fn vault_fill_rejects_wrong_site_denied_approval_and_locked_vault() {
    let dir = create_vault();
    let elsewhere = add_login(dir.path(), "Elsewhere", "shop.example.com");
    let page = FakePage::new(
        "http://localhost:3000/native",
        vec![
            login_field("email", "email"),
            login_field("password", "password"),
        ],
    );
    let session = session_for(page.clone());
    open_page(&session, "http://localhost:3000/native").await;
    let approver = Arc::new(TestApprover::new(ApprovalAnswer::Once));
    let tool = VaultTool::new(dir.path())
        .with_browser(session.clone())
        .with_gate(approver_gate(dir.path(), approver.clone()));
    let output = tool
        .run(json!({"action": "fill", "credentialId": elsewhere}))
        .await
        .unwrap();
    let value: Value = serde_json::from_str(&output.content).unwrap();
    let error = value["error"].as_str().unwrap();
    assert!(error.contains("not authorized for localhost"));
    assert!(!error.contains("shop.example.com"));
    assert!(page.writes().is_empty());
    assert!(approver.seen.lock().unwrap().is_empty());

    let denied_dir = create_vault();
    let login = add_login(denied_dir.path(), "Shop", "localhost");
    let denied_page = FakePage::new(
        "http://localhost:3000/native",
        vec![
            login_field("email", "email"),
            login_field("password", "password"),
        ],
    );
    let denied_session = session_for(denied_page.clone());
    open_page(&denied_session, "http://localhost:3000/native").await;
    let denied = Arc::new(TestApprover::new(ApprovalAnswer::No));
    let denied_tool = VaultTool::new(denied_dir.path())
        .with_browser(denied_session)
        .with_gate(approver_gate(denied_dir.path(), denied.clone()));
    let error = denied_tool
        .run(json!({"action": "fill", "credentialId": login}))
        .await
        .unwrap_err();
    assert!(matches!(error, ToolError::Denied(_)), "{error}");
    assert!(error.to_string().contains("denied") || error.to_string().contains("person said no"));
    assert_eq!(denied.seen.lock().unwrap().len(), 1);
    assert!(denied_page.writes().is_empty());

    let locked_dir = create_vault();
    let locked_login = add_login(locked_dir.path(), "Shop", "localhost");
    let locked_page = FakePage::new(
        "http://localhost:3000/native",
        vec![
            login_field("email", "email"),
            login_field("password", "password"),
        ],
    );
    let locked_session = session_for(locked_page.clone());
    open_page(&locked_session, "http://localhost:3000/native").await;
    lock_vault(locked_dir.path());
    let locked_approver = Arc::new(TestApprover::new(ApprovalAnswer::Once));
    let locked_tool = VaultTool::new(locked_dir.path())
        .with_browser(locked_session.clone())
        .with_gate(approver_gate(locked_dir.path(), locked_approver.clone()));
    let output = locked_tool
        .run(json!({"action": "fill", "credentialId": locked_login}))
        .await
        .unwrap();
    let value: Value = serde_json::from_str(&output.content).unwrap();
    assert!(value["error"].as_str().unwrap().contains("locked"));
    assert!(locked_page.writes().is_empty());
    assert_eq!(locked_approver.seen.lock().unwrap().len(), 1);
    let listed = locked_tool.run(json!({"action": "list"})).await.unwrap();
    let listed: Value = serde_json::from_str(&listed.content).unwrap();
    assert_eq!(listed["locked"], json!(true));
    assert!(listed["note"].as_str().unwrap().contains("vault is locked"));

    let unlocked_approver = Arc::new(TestApprover::unlocking(locked_dir.path(), PIN));
    let unlocked_tool = VaultTool::new(locked_dir.path())
        .with_browser(locked_session)
        .with_gate(approver_gate(locked_dir.path(), unlocked_approver));
    let output = unlocked_tool
        .run(json!({"action": "fill", "credentialId": locked_login}))
        .await
        .unwrap();
    let value: Value = serde_json::from_str(&output.content).unwrap();
    assert_eq!(value["status"], json!("filled"));
    assert_eq!(locked_page.writes().len(), 2);

    let isolated = tempdir().unwrap();
    let plain = VaultTool::new(isolated.path());
    let output = plain
        .run(json!({"action": "fill", "credentialId": "x"}))
        .await
        .unwrap();
    let value: Value = serde_json::from_str(&output.content).unwrap();
    assert!(value["error"].as_str().unwrap().contains("browser"));

    let no_site_dir = create_vault();
    let no_site_login = add_login(no_site_dir.path(), "Shop", "localhost");
    let page = FakePage::new("about:blank", Vec::new());
    let session = session_for(page);
    let approver = Arc::new(TestApprover::new(ApprovalAnswer::Once));
    let no_site = VaultTool::new(no_site_dir.path())
        .with_browser(session)
        .with_gate(approver_gate(no_site_dir.path(), approver.clone()));
    let output = no_site
        .run(json!({"action": "fill", "credentialId": no_site_login}))
        .await
        .unwrap();
    let value: Value = serde_json::from_str(&output.content).unwrap();
    assert!(value["error"].as_str().unwrap().contains("no site is open"));
    assert!(approver.seen.lock().unwrap().is_empty());
}

const SKILL_BODY: &str = "---\nname: orders\ndescription: Check live orders.\nversion: 1.2.3\n---\n\n# Orders\n\nDo the thing.\n";

fn put_skill(root: &Path, name: &str, body: &str) {
    let dir = root.join(name);
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("SKILL.md"), body).unwrap();
}

#[tokio::test]
async fn skill_tool_lists_views_gates_and_resets_product_skills() {
    let dir = tempdir().unwrap();
    let primary = dir.path().join("primary");
    let product = dir.path().join("product");
    put_skill(&primary, "orders", SKILL_BODY);
    put_skill(&primary, "broken", "# no frontmatter\n");
    put_skill(
        &product,
        "orders",
        "---\nname: orders\ndescription: Shipped orders.\nversion: 1.0.0\n---\n\n# Orders\n\nShipped body.\n",
    );
    let tool = SkillTool::new(vec![primary.clone(), product.clone()]);
    assert_eq!(tool.name(), SKILL_TOOL);
    assert_eq!(tool.name(), "skill");
    assert_eq!(
        tool.description(),
        "Lists or activates a skill under skills/<name>/SKILL.md on demand. `reset` puts the shipped original of a product skill back over the local copy."
    );
    let schema = tool.parameters();
    assert_eq!(
        schema["properties"]["action"]["enum"],
        json!(["view", "list", "reset"])
    );
    assert_eq!(schema["properties"]["name"]["type"], json!("string"));
    assert_eq!(schema["properties"]["skill"]["type"], json!("string"));
    assert!(schema.get("required").is_none());

    let listed = tool.run(json!({"action": "list"})).await.unwrap();
    let listed: Value = serde_json::from_str(&listed.content).unwrap();
    let skills = listed["skills"].as_array().unwrap();
    assert_eq!(skills.len(), 2);
    let orders = skills
        .iter()
        .find(|item| item["skill"] == json!("orders"))
        .unwrap();
    assert_eq!(orders["state"], json!("active"));
    assert_eq!(orders["valid"], json!(true));
    assert_eq!(orders["version"], json!("1.2.3"));
    assert_eq!(orders["description"], json!("Check live orders."));
    assert_eq!(orders["reason"], Value::Null);
    let broken = skills
        .iter()
        .find(|item| item["skill"] == json!("broken"))
        .unwrap();
    assert_eq!(broken["valid"], json!(false));

    let viewed = tool.run(json!({"name": "orders"})).await.unwrap();
    let viewed: Value = serde_json::from_str(&viewed.content).unwrap();
    assert_eq!(viewed["name"], json!("orders"));
    assert_eq!(viewed["description"], json!("Check live orders."));
    assert_eq!(viewed["version"], json!("1.2.3"));
    assert!(
        viewed["content"]
            .as_str()
            .unwrap()
            .contains("Do the thing.")
    );
    assert!(viewed["path"].as_str().unwrap().ends_with("SKILL.md"));
    let alias = tool
        .run(json!({"action": "view", "skill": "orders"}))
        .await
        .unwrap();
    assert!(alias.content.contains("Do the thing."));

    let missing_name = tool.run(json!({"action": "view"})).await.unwrap_err();
    assert!(missing_name.to_string().contains("requires skill or name"));
    let default_action_missing = tool.run(json!({})).await.unwrap_err();
    assert!(
        default_action_missing
            .to_string()
            .contains("requires skill or name")
    );
    let missing_skill = tool
        .run(json!({"action": "view", "name": "absent"}))
        .await
        .unwrap_err();
    assert!(
        missing_skill
            .to_string()
            .contains("cannot read skill 'absent'")
    );
    let unknown = tool.run(json!({"action": "nope"})).await.unwrap_err();
    assert!(unknown.to_string().contains("unknown skill action"));

    fs::write(
        primary.join("orders").join("SKILL.md"),
        SKILL_BODY.replace("Do the thing.", "Local edit."),
    )
    .unwrap();
    let reset = tool
        .run(json!({"action": "reset", "name": "orders"}))
        .await
        .unwrap();
    let reset: Value = serde_json::from_str(&reset.content).unwrap();
    assert_eq!(reset["reset"], json!(true));
    assert_eq!(reset["name"], json!("orders"));
    assert!(
        reset["path"]
            .as_str()
            .unwrap()
            .ends_with("orders\\SKILL.md")
            || reset["path"].as_str().unwrap().ends_with("orders/SKILL.md")
    );
    let restored = fs::read_to_string(primary.join("orders").join("SKILL.md")).unwrap();
    assert!(restored.contains("Shipped body."));

    let single = SkillTool::new(vec![primary.clone()]);
    let no_product = single
        .run(json!({"action": "reset", "name": "orders"}))
        .await
        .unwrap_err();
    assert!(
        no_product
            .to_string()
            .contains("no product skill 'orders' to reset")
    );
    let no_reset = SkillTool::new(vec![primary.clone()]).with_can_reset(false);
    assert_eq!(
        no_reset.parameters()["properties"]["action"]["enum"],
        json!(["view", "list"])
    );
    assert!(!no_reset.description().contains("reset"));
    let refused = no_reset
        .run(json!({"action": "reset", "name": "orders"}))
        .await
        .unwrap_err();
    assert!(refused.to_string().contains("Reset is outside"));

    let denied_policy = Policy::new(PolicyOptions {
        tool_rules: BTreeMap::from([("skill".to_owned(), ToolRule::Whole(ActionRule::Deny))]),
        ..PolicyOptions::default()
    });
    let gated =
        SkillTool::new(vec![primary]).with_gate(GateContext::new(dir.path(), denied_policy));
    let blocked = gated.run(json!({"action": "list"})).await.unwrap_err();
    assert!(matches!(blocked, ToolError::Denied(_)));
}

struct FakeClassifier;

impl Classifier for FakeClassifier {
    fn classify<'a>(
        &'a self,
        request: &'a DecisionRequest,
    ) -> BoxFuture<'a, Result<DecisionAnswer, String>> {
        Box::pin(async move {
            let mut answers = serde_json::Map::new();
            answers.insert("ok".to_owned(), json!(request.state.contains("good")));
            Ok(DecisionAnswer {
                model: "fake".to_owned(),
                answers,
            })
        })
    }
}

struct FakeCall;

impl StartCall for FakeCall {
    fn start<'a>(
        &'a self,
        _reason: &'a str,
        _context: Option<&'a str>,
        _initiator: &'a str,
        _chat_session_id: Option<&'a str>,
        _owner: Option<Arc<kou::gateway::call::channel::VoiceChannel>>,
    ) -> BoxFuture<'a, Result<CallOutcome, String>> {
        Box::pin(async {
            Ok(CallOutcome {
                id: Some("call-1".to_owned()),
                answered: true,
                reason: None,
                channel: None,
                instruction: None,
            })
        })
    }
}

async fn assert_clear_call(tool: &Arc<dyn Tool>) {
    let schema = tool.parameters();
    assert_eq!(schema["type"], json!("object"), "{}", tool.name());
    assert!(schema["properties"].is_object(), "{}", tool.name());
    assert!(!tool.description().is_empty(), "{}", tool.name());
    match tool.run(json!({})).await {
        Ok(output) => assert!(!output.content.is_empty(), "{}", tool.name()),
        Err(error) => assert!(!error.to_string().trim().is_empty(), "{}", tool.name()),
    }
}

fn fake_subagent_runner() -> Arc<dyn TurnRunner> {
    Arc::new(FnRunner(
        |_request: kou::subagents::WorkerRequest, _cancel: kou::subagents::CancelToken| {
            let reply: BoxFuture<'static, Result<WorkerReply, String>> = Box::pin(async {
                Ok(WorkerReply {
                    text: "done".to_owned(),
                    messages: Vec::new(),
                })
            });
            reply
        },
    ))
}

#[tokio::test]
async fn registered_tools_have_expected_names_schemas_and_clear_errors() {
    let dir = tempdir().unwrap();
    let memory = dir.path().join("memory");
    let token = kou::tools::portable_tools(dir.path().to_path_buf(), memory.clone());
    let mut names: Vec<&str> = token.iter().map(|tool| tool.name()).collect();
    names.sort();
    assert_eq!(
        names,
        vec![
            "clarify",
            "manual",
            "memory",
            "record",
            "search_history",
            "sessions",
            "skill",
            "todo",
            "vault",
            "widget",
        ]
    );
    for tool in &token {
        assert_clear_call(tool).await;
    }
    assert_eq!(
        extra_tools(dir.path().to_path_buf(), memory.clone())
            .iter()
            .map(|tool| tool.name())
            .collect::<Vec<_>>(),
        vec!["memory", "todo", "vault"]
    );

    let vault = token.iter().find(|tool| tool.name() == "vault").unwrap();
    let vault_schema = vault.parameters();
    let actions = vault_schema["properties"]["action"]["enum"]
        .as_array()
        .unwrap();
    for action in ["list", "fill", "result"] {
        assert!(
            actions.iter().any(|value| value == action),
            "missing {action}"
        );
    }
    assert!(vault_schema["properties"]["credentialId"].is_object());
    assert!(
        vault_schema["properties"]["credentialId"]["description"]
            .as_str()
            .unwrap()
            .contains("fill")
    );
    assert!(vault
        .description()
        .contains("`fill` (credentialId) asks the person to approve, unless they allowed that one to be used without asking"));
    assert!(vault.description().contains(
        "Every approval takes their PIN, so a locked vault is normal: call `fill` anyway."
    ));
    let skill = token.iter().find(|tool| tool.name() == "skill").unwrap();
    assert!(
        skill
            .description()
            .starts_with("Lists or activates a skill")
    );
    assert_eq!(
        skill.parameters()["properties"]["action"]["enum"],
        json!(["view", "list", "reset"])
    );
    let _: Option<&kou::tools::SkillTool> = None;

    let mut registry = ToolRegistry::new();
    register_all(&mut registry, dir.path(), &memory).unwrap();
    assert_eq!(registry.names().len(), 10);
    for name in registry.names() {
        assert!(token.iter().any(|tool| tool.name() == name));
    }
    let mut extra_registry = ToolRegistry::new();
    register_extra_tools(&mut extra_registry, dir.path(), &memory).unwrap();
    assert_eq!(extra_registry.names(), vec!["memory", "todo", "vault"]);
    assert_eq!(
        kou::tools::portable_tools(dir.path().to_path_buf(), memory).len(),
        10
    );

    let gate =
        GateContext::new(dir.path(), Policy::new(PolicyOptions::default())).with_ungated(true);
    let classify = ClassifyTool::new(gate.clone(), Arc::new(FakeClassifier));
    assert_eq!(classify.name(), "classify");
    let output = classify
        .run(json!({"state": "good", "questions": {"ok": {"type": "binary"}}}))
        .await
        .unwrap();
    let value: Value = serde_json::from_str(&output.content).unwrap();
    assert_eq!(value["answers"]["ok"], json!(true));
    registry.register(Arc::new(classify)).unwrap();
    assert!(registry.names().contains(&"classify".to_owned()));

    let manual = create_manual_tool(&ManualContext::new(dir.path()));
    assert_eq!(manual.name(), "manual");
    assert_clear_call(&manual).await;
    let record = RecordTool::new(dir.path());
    assert_eq!(record.name(), "record");
    let record: Arc<dyn Tool> = Arc::new(record);
    assert_clear_call(&record).await;

    let process = ProcessManageTool::new(Arc::new(ProcessRegistry::new()));
    assert_eq!(process.name(), "process_manage");
    let error = process.run(json!({})).await.unwrap_err();
    assert!(error.to_string().contains("action is required"));
    let listed = process.run(json!({"action": "list"})).await.unwrap();
    assert!(serde_json::from_str::<Value>(&listed.content).is_ok());

    let computer = ComputerTool::with_controller(
        Arc::new(ComputerController::default_backend()),
        dir.path().to_path_buf(),
        None,
    );
    assert_eq!(computer.name(), "computer");
    assert!(computer.run(json!({})).await.is_err());
    let browser = BrowserTool::new(dir.path().to_path_buf(), Arc::new(BrowserSession::new()));
    assert_eq!(browser.name(), "browser");
    assert!(browser.run(json!({})).await.is_err());
    let codemode = CodemodeTool::new(CodemodeOptions {
        catalog: Arc::new(Vec::<kou::codemode::CodemodeCatalogEntry>::new),
        core_tools: Arc::new(Vec::<String>::new),
        host: Arc::new(|_request: String| {
            let reply: BoxFuture<'static, Result<Value, String>> =
                Box::pin(async { Err("host unavailable".to_owned()) });
            reply
        }),
        timeout: None,
        spill_dir: None,
    });
    assert_eq!(codemode.name(), "codemode");
    let codemode: Arc<dyn Tool> = Arc::new(codemode);
    assert_clear_call(&codemode).await;
    let mcp = McpDispatchTool::new(Arc::new(tokio::sync::RwLock::new(McpManager::new())));
    assert_eq!(mcp.name(), "mcp");
    assert!(
        mcp.run(json!({}))
            .await
            .unwrap_err()
            .to_string()
            .contains("server")
    );
    let call = CallTool::new(gate.clone(), Arc::new(FakeCall));
    assert_eq!(call.name(), "call");
    let clarify = ClarifyTool::new(gate.clone());
    assert_eq!(clarify.name(), "clarify");
    let widget = WidgetTool::new(gate);
    assert_eq!(widget.name(), "widget");
    let delegate = DelegateTaskTool::new(DelegateRuntime::new(dir.path(), fake_subagent_runner()));
    assert_eq!(delegate.name(), "delegate_task");
    let schema = delegate.parameters();
    assert_eq!(
        schema["properties"]["action"]["enum"],
        json!(["start", "send", "tail", "list", "finish"])
    );
    let output = delegate.run(json!({"action": "list"})).await.unwrap();
    let value: Value = serde_json::from_str(&output.content).unwrap();
    assert_eq!(value["action"], json!("list"));
    let vault_file = vault_file(dir.path());
    assert!(!vault_file.exists() || vault_file.is_file());
}
