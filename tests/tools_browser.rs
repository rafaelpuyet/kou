use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use kou::tools::browser::backend::{
    ActTarget, BoxFuture, BrowserDriver, CdpControl, DialogSeen, DialogSpec, DriverResult,
    FrameCallback, NavResult, PageDriver, ScreenshotRequest,
};
use kou::tools::browser::*;
use kou::tools::with_run_scope;
use kou::tools::{
    ActionRule, ApprovalAnswer, ApprovalRequest, Approver, PermissionMode, Policy, PolicyOptions,
    Tool, ToolRegistry, ToolRule,
};
use serde_json::{Value, json};
use tokio::sync::{mpsc, watch};

#[derive(Default)]
struct FakePageState {
    url: String,
    title: String,
    body: String,
    closed: bool,
    input_values: Vec<String>,
    dialog: Option<(String, String)>,
    history: Vec<String>,
    last_value: String,
    find_payload: Option<Value>,
    frames: Vec<String>,
    clicks: Vec<String>,
    uploads: Vec<String>,
    pressed: Vec<String>,
    scrolled: Vec<i64>,
    wheels: Vec<(f64, f64, i64)>,
    fill_count: usize,
}

struct FakeControl {
    calls: Mutex<Vec<(String, Value)>>,
    on_frame: Mutex<Option<FrameCallback>>,
    detached: AtomicBool,
}

impl FakeControl {
    fn new() -> Arc<Self> {
        Arc::new(FakeControl {
            calls: Mutex::new(Vec::new()),
            on_frame: Mutex::new(None),
            detached: AtomicBool::new(false),
        })
    }

    fn record(&self, method: &str, params: Value) {
        self.calls.lock().unwrap().push((method.to_owned(), params));
    }

    fn calls(&self) -> Vec<(String, Value)> {
        self.calls.lock().unwrap().clone()
    }

    fn emit_frame(&self, data: &str, session_id: i64) {
        let callback = self.on_frame.lock().unwrap().clone();
        if let Some(callback) = callback {
            callback(data.to_owned(), session_id);
        }
    }
}

impl CdpControl for FakeControl {
    fn start_screencast(
        &self,
        width: u32,
        height: u32,
        on_frame: FrameCallback,
    ) -> BoxFuture<'_, DriverResult<()>> {
        self.record(
            "Page.startScreencast",
            json!({"format": "jpeg", "quality": 70, "maxWidth": width, "maxHeight": height, "everyNthFrame": 1}),
        );
        *self.on_frame.lock().unwrap() = Some(on_frame);
        Box::pin(async { Ok(()) })
    }

    fn stop_screencast(&self) -> BoxFuture<'_, ()> {
        self.record("Page.stopScreencast", Value::Null);
        Box::pin(async {})
    }

    fn detach(&self) -> BoxFuture<'_, ()> {
        self.detached.store(true, Ordering::SeqCst);
        Box::pin(async {})
    }

    fn send<'a>(&'a self, method: &'a str, params: Value) -> BoxFuture<'a, DriverResult<()>> {
        self.record(method, params);
        Box::pin(async { Ok(()) })
    }
}

struct FakePage {
    state: Mutex<FakePageState>,
    control: Arc<FakeControl>,
}

impl FakePage {
    fn new() -> Arc<Self> {
        let state = FakePageState {
            url: "about:blank".to_owned(),
            title: "Ingresar".to_owned(),
            body: "hola mundo".to_owned(),
            ..FakePageState::default()
        };
        Arc::new(FakePage {
            state: Mutex::new(state),
            control: FakeControl::new(),
        })
    }

    fn set_url(&self, url: &str) {
        self.state.lock().unwrap().url = url.to_owned();
    }

    fn set_body(&self, body: &str) {
        self.state.lock().unwrap().body = body.to_owned();
    }

    fn set_title(&self, title: &str) {
        self.state.lock().unwrap().title = title.to_owned();
    }

    fn set_dialog(&self, kind: &str, message: &str) {
        self.state.lock().unwrap().dialog = Some((kind.to_owned(), message.to_owned()));
    }

    fn url_now(&self) -> String {
        self.state.lock().unwrap().url.clone()
    }
}

impl PageDriver for FakePage {
    fn url(&self) -> BoxFuture<'_, String> {
        Box::pin(async move { self.state.lock().unwrap().url.clone() })
    }

    fn title(&self) -> BoxFuture<'_, String> {
        Box::pin(async move { self.state.lock().unwrap().title.clone() })
    }

    fn goto<'a>(
        &'a self,
        url: &'a str,
        _timeout_ms: u64,
    ) -> BoxFuture<'a, DriverResult<NavResult>> {
        Box::pin(async move {
            let mut state = self.state.lock().unwrap();
            let previous = state.url.clone();
            state.history.push(previous);
            state.url = url.to_owned();
            Ok(NavResult {
                status: Some(200),
                same_document: false,
            })
        })
    }

    fn close(&self) -> BoxFuture<'_, ()> {
        self.state.lock().unwrap().closed = true;
        Box::pin(async {})
    }

    fn is_closed(&self) -> bool {
        self.state.lock().unwrap().closed
    }

    fn set_default_timeout(&self, _timeout_ms: u64) {}

    fn wait_for_load_state<'a>(&'a self, _state: &'a str, _timeout_ms: u64) -> BoxFuture<'a, ()> {
        Box::pin(async {})
    }

    fn frame_urls(&self) -> BoxFuture<'_, Vec<String>> {
        Box::pin(async move {
            let state = self.state.lock().unwrap();
            let mut urls = vec![state.url.clone()];
            urls.extend(state.frames.iter().cloned());
            urls
        })
    }

    fn evaluate_owned(
        &self,
        _frame: usize,
        expression: String,
    ) -> BoxFuture<'_, DriverResult<Value>> {
        Box::pin(async move {
            let state = self.state.lock().unwrap();
            if expression.contains("const covered") && expression.contains("labelChars") {
                if let Some(payload) = &state.find_payload {
                    return Ok(payload.clone());
                }
                return Ok(json!({
                    "items": [{"tag": "button", "role": "button", "label": "Entrar", "selector": "#login"}],
                    "total": 1
                }));
            }
            if expression.contains("main, article") && expression.contains("innerText") {
                return Ok(Value::String(state.body.clone()));
            }
            if expression.contains("document.body ?") {
                return Ok(Value::String(state.body.clone()));
            }
            if expression.contains("#captcha-form") {
                return Ok(Value::Bool(false));
            }
            if expression.contains("document.querySelectorAll(") {
                return Ok(json!(0));
            }
            if expression.contains("document.title") {
                return Ok(Value::String(state.title.clone()));
            }
            Ok(Value::String("Ingresar".to_owned()))
        })
    }

    fn go_back(&self) -> BoxFuture<'_, DriverResult<()>> {
        Box::pin(async move {
            let mut state = self.state.lock().unwrap();
            if let Some(previous) = state.history.pop() {
                state.url = previous;
            }
            Ok(())
        })
    }

    fn click<'a>(
        &'a self,
        target: &'a ActTarget,
        dialog: Option<DialogSpec>,
    ) -> BoxFuture<'a, DriverResult<Option<DialogSeen>>> {
        Box::pin(async move {
            let mut state = self.state.lock().unwrap();
            let label = target
                .selector
                .clone()
                .or_else(|| target.at.map(|(x, y)| format!("{x},{y}")))
                .unwrap_or_default();
            state.clicks.push(label);
            let configured = state.dialog.clone();
            drop(state);
            Ok(configured.map(|(dialog_type, message)| DialogSeen {
                dialog_type,
                message,
                accepted: dialog.as_ref().map(|spec| spec.accept).unwrap_or(false),
            }))
        })
    }

    fn fill<'a>(
        &'a self,
        _target: &'a ActTarget,
        value: &'a str,
    ) -> BoxFuture<'a, DriverResult<String>> {
        let value = value.to_owned();
        Box::pin(async move {
            let mut state = self.state.lock().unwrap();
            state.last_value = value.clone();
            state.fill_count += 1;
            Ok(value)
        })
    }

    fn select<'a>(
        &'a self,
        _target: &'a ActTarget,
        _value: &'a str,
    ) -> BoxFuture<'a, DriverResult<()>> {
        Box::pin(async { Ok(()) })
    }

    fn upload<'a>(
        &'a self,
        _target: &'a ActTarget,
        path: &'a str,
    ) -> BoxFuture<'a, DriverResult<()>> {
        let path = path.to_owned();
        Box::pin(async move {
            self.state.lock().unwrap().uploads.push(path);
            Ok(())
        })
    }

    fn hover<'a>(&'a self, _target: &'a ActTarget) -> BoxFuture<'a, DriverResult<()>> {
        Box::pin(async { Ok(()) })
    }

    fn scroll<'a>(
        &'a self,
        target: Option<&'a ActTarget>,
        amount: i64,
    ) -> BoxFuture<'a, DriverResult<Option<String>>> {
        Box::pin(async move {
            let recorded = {
                let mut state = self.state.lock().unwrap();
                state.scrolled.push(amount);
                target.is_none()
            };
            Ok(recorded.then(|| format!("{amount}/1000")))
        })
    }

    fn wheel(&self, x: f64, y: f64, delta_y: i64) -> BoxFuture<'_, DriverResult<()>> {
        Box::pin(async move {
            self.state.lock().unwrap().wheels.push((x, y, delta_y));
            Ok(())
        })
    }

    fn press<'a>(&'a self, key: &'a str) -> BoxFuture<'a, DriverResult<()>> {
        let key = key.to_owned();
        Box::pin(async move {
            self.state.lock().unwrap().pressed.push(key);
            Ok(())
        })
    }

    fn screenshot<'a>(
        &'a self,
        _request: &'a ScreenshotRequest,
    ) -> BoxFuture<'a, DriverResult<Vec<u8>>> {
        Box::pin(async { Ok(vec![137, 80, 78, 71]) })
    }

    fn viewport_size(&self) -> BoxFuture<'_, Option<(f64, f64)>> {
        Box::pin(async { Some((800.0, 600.0)) })
    }

    fn live_control(&self) -> BoxFuture<'_, DriverResult<Arc<dyn CdpControl>>> {
        Box::pin(async move {
            let control: Arc<dyn CdpControl> = self.control.clone();
            Ok(control)
        })
    }

    fn selector_exists<'a>(&'a self, _frame: usize, _selector: &'a str) -> BoxFuture<'a, bool> {
        Box::pin(async { true })
    }

    fn selector_matches<'a>(
        &'a self,
        _frame: usize,
        field_selector: &'a str,
        selector: &'a str,
    ) -> BoxFuture<'a, bool> {
        Box::pin(async move { field_selector == selector })
    }

    fn input_values(&self, _frame: usize) -> BoxFuture<'_, Vec<String>> {
        Box::pin(async move { self.state.lock().unwrap().input_values.clone() })
    }
}

struct FakeBrowser {
    pages: Mutex<Vec<Arc<FakePage>>>,
    closes: AtomicUsize,
}

impl FakeBrowser {
    fn new() -> Arc<Self> {
        Arc::new(FakeBrowser {
            pages: Mutex::new(Vec::new()),
            closes: AtomicUsize::new(0),
        })
    }

    fn page(&self, index: usize) -> Arc<FakePage> {
        self.pages.lock().unwrap()[index].clone()
    }

    fn last_page(&self) -> Arc<FakePage> {
        self.pages.lock().unwrap().last().unwrap().clone()
    }

    fn created(&self) -> usize {
        self.pages.lock().unwrap().len()
    }

    fn closes(&self) -> usize {
        self.closes.load(Ordering::SeqCst)
    }
}

impl BrowserDriver for FakeBrowser {
    fn new_page(&self) -> BoxFuture<'_, DriverResult<Arc<dyn PageDriver>>> {
        Box::pin(async move {
            let page = FakePage::new();
            self.pages.lock().unwrap().push(page.clone());
            let driver: Arc<dyn PageDriver> = page;
            Ok(driver)
        })
    }

    fn pages(&self) -> BoxFuture<'_, Vec<Arc<dyn PageDriver>>> {
        Box::pin(async move {
            self.pages
                .lock()
                .unwrap()
                .iter()
                .filter(|page| !page.is_closed())
                .map(|page| page.clone() as Arc<dyn PageDriver>)
                .collect()
        })
    }

    fn is_connected(&self) -> bool {
        true
    }

    fn close(&self) -> BoxFuture<'_, ()> {
        self.closes.fetch_add(1, Ordering::SeqCst);
        Box::pin(async {})
    }
}

fn connect_fn(browser: Arc<FakeBrowser>) -> ConnectFn {
    Arc::new(move || {
        let browser = browser.clone();
        Box::pin(async move { Ok(browser as Arc<dyn BrowserDriver>) })
    })
}

fn options() -> BrowserLaunchOptions {
    BrowserLaunchOptions {
        args: Vec::new(),
        executable_path: None,
        channel: None,
        cdp_endpoint: None,
        profile_dir: PathBuf::from("data/browser-profile"),
    }
}

fn fake_session(
    browser: Arc<FakeBrowser>,
    tabs_path: Option<PathBuf>,
    now: Option<Arc<dyn Fn() -> i64 + Send + Sync>>,
) -> BrowserSession {
    BrowserSession::with_options(
        options(),
        SessionDeps {
            connect: Some(connect_fn(browser)),
            tabs_path,
            now_ms: now,
        },
    )
}

fn fixed_clock(start: i64) -> (Arc<AtomicI64>, Arc<dyn Fn() -> i64 + Send + Sync>) {
    let clock = Arc::new(AtomicI64::new(start));
    let reader = clock.clone();
    (clock, Arc::new(move || reader.load(Ordering::SeqCst)))
}

#[test]
fn schema_description_and_action_parsing_contract() {
    let browser = FakeBrowser::new();
    let session = Arc::new(fake_session(browser, None, None));
    let tool = BrowserTool::new("data", session.clone());
    assert!(
        tool.description()
            .starts_with("Uses the web through a real browser.")
    );
    assert!(tool.description().contains("handoff"));
    let schema = tool.parameters();
    let actions: Vec<&str> = schema["properties"]["action"]["enum"]
        .as_array()
        .unwrap()
        .iter()
        .map(|value| value.as_str().unwrap())
        .collect();
    assert_eq!(
        actions,
        [
            "search", "open", "read", "ask", "find", "act", "tabs", "shot", "eval", "handoff"
        ]
    );
    assert_eq!(schema["required"], json!(["action"]));
    assert_eq!(schema["properties"]["limit"]["maximum"], json!(60));
    assert_eq!(schema["properties"]["steps"]["maxItems"], json!(12));
    assert_eq!(schema["properties"]["count"]["default"], json!(5));
    assert_eq!(
        schema["properties"]["steps"]["items"]["properties"]["do"]["enum"],
        json!([
            "click", "fill", "select", "upload", "press", "scroll", "back", "hover"
        ])
    );

    let parsed = parse_input(&json!({"action": "find"})).unwrap();
    assert_eq!(parsed.action, BrowserAction::Find);
    assert_eq!(parsed.limit, 40);
    assert_eq!(parsed.on_error, "stop");
    let parsed =
        parse_input(&json!({"action": "act", "steps": [{"do": "click", "ref": "e1"}]})).unwrap();
    assert_eq!(parsed.steps.unwrap()[0].verb, ActVerb::Click);
    assert!(parse_input(&json!({"action": "navigate"})).is_err());
    assert!(parse_input(&json!({})).is_err());
    assert!(parse_input(&json!({"action": "open", "url": "not a url"})).is_err());
    assert!(parse_input(&json!({"action": "open", "url": ""})).is_err());
    assert!(parse_input(&json!({"action": "search", "query": "", "count": 5})).is_err());
    assert!(parse_input(&json!({"action": "search", "count": 11})).is_err());
    assert!(parse_input(&json!({"action": "act", "steps": []})).is_err());
    assert!(
        parse_input(&json!({"action": "act", "steps": (0..13).map(|_| json!({"do": "back"})).collect::<Vec<_>>()}))
            .is_err()
    );
    assert!(
        parse_input(&json!({"action": "handoff", "message": "uno dos tres cuatro cinco seis"}))
            .is_err()
    );
    assert!(parse_input(&json!({"action": "ask", "urls": ["https://a.test"]})).is_err());
    assert!(parse_input(&json!({"action": "eval", "js": ""})).is_err());

    assert_eq!(
        parse_answer("```json\n{\"answer\":\" Dice hola \",\"quotes\":[\"hola\", 3]}\n```"),
        (Some("Dice hola".to_owned()), vec!["hola".to_owned()])
    );
    assert_eq!(parse_answer("not json"), (None, Vec::new()));
}

#[test]
fn redaction_masks_variants_and_short_codes_by_boundary() {
    let variants = secret_variants("4111 1111 1211 1111");
    assert!(variants.contains(&"4111 1111 1211 1111".to_owned()));
    assert!(variants.contains(&"4111111112111111".to_owned()));
    assert!(variants.contains(&"4111%201111%201211%201111".to_owned()));
    assert!(contains_secret("4111 1111 1211 1111", &variants));
    assert!(contains_secret("card=4111111112111111", &variants));
    assert!(!contains_secret("Total $1987", &["987".to_owned()]));
    assert!(contains_secret("code 987", &["987".to_owned()]));

    let identifier = secret_variants("12.345.678-5");
    assert!(contains_secret("12 345 678 - 5", &identifier));
    assert_eq!(
        redact_secrets(
            "Total $1987, me@example.com",
            &secret_variants("me@example.com")
        ),
        "Total $1987, ••••"
    );
    assert_eq!(redact_secrets("4111 1111 1211 1111", &variants), MASKED);
    let with_short = vec!["4111111112111111".to_owned(), "4111".to_owned()];
    assert_eq!(
        redact_secrets("x 4111111112111111 y", &with_short),
        "x •••• y"
    );
}

#[test]
fn find_script_is_generated_with_page_search_markers() {
    assert!(FIND_SCRIPT.contains("querySelectorAll"));
    assert!(FIND_SCRIPT.contains("nth-child"));
    assert!(FIND_SCRIPT.contains("a[href],button,input,textarea,select"));
    assert!(FIND_SCRIPT.contains("••••"));
    let expression = find_script::find_expression("login", 40, 90, &["#cc".to_owned()]);
    assert!(expression.starts_with('('));
    assert!(expression.contains("\"what\":\"login\""));
    assert!(expression.contains("\"limit\":40"));
    assert!(expression.contains("\"labelChars\":90"));
    assert!(expression.contains("\"covered\":[\"#cc\"]"));
}

#[test]
fn search_market_and_encoding_match_contract() {
    let env = HashMap::from([("LANG".to_owned(), "x".to_owned())]);
    let system = |zone: &str, locale: &str| SystemInfo {
        locale: locale.to_owned(),
        time_zone: zone.to_owned(),
    };
    assert_eq!(
        system_market(system("UTC", "pt-BR"), &env, "linux"),
        Market {
            language: Some("pt".to_owned()),
            region: Some("br".to_owned())
        }
    );
    assert_eq!(
        system_market(system("America/Santiago", "es-ES"), &env, "linux"),
        Market {
            language: Some("es".to_owned()),
            region: Some("cl".to_owned())
        }
    );
    let generic_env = HashMap::from([("LANG".to_owned(), "C.UTF-8".to_owned())]);
    assert_eq!(
        system_market(system("Europe/Berlin", "en-US"), &generic_env, "linux"),
        Market {
            language: Some("de".to_owned()),
            region: Some("de".to_owned())
        }
    );
    assert_eq!(
        system_market(system("America/Bogota", "en-US"), &HashMap::new(), "linux"),
        Market {
            language: Some("es".to_owned()),
            region: Some("co".to_owned())
        }
    );
    assert_eq!(
        system_market(system("UTC", "en-US"), &HashMap::new(), "linux"),
        Market::default()
    );
    assert_eq!(
        parse_market("cl-CL"),
        Some(Market {
            language: Some("es".to_owned()),
            region: Some("cl".to_owned())
        })
    );
    assert_eq!(
        parse_market("ca-fr"),
        Some(Market {
            language: Some("fr".to_owned()),
            region: Some("ca".to_owned())
        })
    );
    assert_eq!(parse_market(""), None);

    assert_eq!(
        search_url(EngineId::Google, "a b", &Market::default()),
        "https://www.google.com/search?q=a+b&pws=0&num=20"
    );
    assert_eq!(
        search_url(EngineId::Duckduckgo, "a b", &Market::default()),
        "https://duckduckgo.com/?q=a+b"
    );
    assert_eq!(
        search_url(EngineId::Bing, "a b", &Market::default()),
        "https://www.bing.com/search?q=a+b"
    );
    assert!(
        search_url(
            EngineId::Duckduckgo,
            "x",
            &Market {
                language: Some("en".to_owned()),
                region: Some("gb".to_owned())
            }
        )
        .contains("kl=uk-en")
    );
    assert_eq!(
        engine_order(SearchMode::Headless, ""),
        vec![EngineId::Duckduckgo, EngineId::Bing, EngineId::Google]
    );
    assert_eq!(
        engine_order(SearchMode::Cdp, ""),
        vec![EngineId::Duckduckgo, EngineId::Google, EngineId::Bing]
    );
    assert_eq!(
        engine_order(SearchMode::Headless, "bing, duckduckgo,bing"),
        vec![EngineId::Bing, EngineId::Duckduckgo]
    );

    let google = decode_result_href(
        EngineId::Google,
        "https://www.google.com/url?q=https://example.test/page",
        "",
    );
    assert_eq!(google.url.as_deref(), Some("https://example.test/page"));
    let goto = decode_result_href(
        EngineId::Google,
        "/goto?url=abc",
        "https://example.test › x",
    );
    assert_eq!(goto.url, None);
    assert_eq!(goto.host, "example.test");
    assert!(
        goto.redirect
            .unwrap()
            .starts_with("https://www.google.com/goto")
    );
    let duck = decode_result_href(
        EngineId::Duckduckgo,
        "https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.test%2Fdocs",
        "",
    );
    assert_eq!(duck.url.as_deref(), Some("https://example.test/docs"));
    let encoded = base64::Engine::encode(
        &base64::engine::general_purpose::URL_SAFE_NO_PAD,
        b"https://example.test/b",
    );
    let bing = decode_result_href(EngineId::Bing, &format!("/ck/a?u=a1{encoded}"), "");
    assert_eq!(bing.url.as_deref(), Some("https://example.test/b"));

    assert_eq!(
        blocked_from("https://example.test/sorry/index", "", false),
        Some(SearchBlock::Captcha)
    );
    assert_eq!(
        blocked_from("https://example.test/", "Verify you are human", false),
        Some(SearchBlock::Captcha)
    );
    assert_eq!(
        blocked_from("https://example.test/", "Before you continue Accept", false),
        Some(SearchBlock::Consent)
    );
    assert_eq!(
        blocked_from("https://example.test/", "results", false),
        None
    );
}

#[tokio::test]
async fn session_tabs_persist_and_restart_with_active_tab() {
    let dir = tempfile::tempdir().unwrap();
    let tabs_path = dir.path().join("browser-tabs.json");
    let fake = FakeBrowser::new();
    let first = fake_session(fake.clone(), Some(tabs_path.clone()), None);
    first.open("https://a.test/", false, "run-a").await.unwrap();
    first
        .new_tab("run-a", Some("https://b.test/"))
        .await
        .unwrap();
    first.open("https://c.test/", false, "run-b").await.unwrap();
    let listed = first.list_tabs("run-a").await;
    assert_eq!(
        listed
            .iter()
            .map(|tab| (tab.id.as_str(), tab.active))
            .collect::<Vec<_>>(),
        vec![("run-a", false), ("run-a::1", true)]
    );
    first.close().await;
    assert!(tabs_path.exists());
    let saved: Value = serde_json::from_str(&std::fs::read_to_string(&tabs_path).unwrap()).unwrap();
    assert_eq!(saved["version"], json!(1));
    assert_eq!(
        saved["tabs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tab| tab["url"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["https://a.test/", "https://b.test/", "https://c.test/"]
    );
    assert_eq!(saved["active"]["run-a"], json!("run-a::1"));

    let second_fake = FakeBrowser::new();
    let second = fake_session(second_fake.clone(), Some(tabs_path.clone()), None);
    second.get_page("run-a").await.unwrap();
    let urls: Vec<String> = (0..second_fake.created())
        .map(|index| second_fake.page(index).url_now())
        .collect();
    assert_eq!(
        urls,
        vec!["https://a.test/", "https://b.test/", "https://c.test/"]
    );
    let page = second.get_page("run-a").await.unwrap();
    assert_eq!(page.url().await, "https://b.test/");
    let tabs = second.list_tabs("run-a").await;
    assert_eq!(tabs.iter().find(|tab| tab.active).unwrap().id, "run-a::1");
    assert_eq!(
        second.current_url("run-b").await.unwrap(),
        "https://c.test/"
    );

    let corrupt = dir.path().join("corrupt.json");
    std::fs::write(&corrupt, "{not json").unwrap();
    let recovered_fake = FakeBrowser::new();
    let recovered = fake_session(recovered_fake, Some(corrupt), None);
    recovered
        .open("https://a.test/", false, "run-a")
        .await
        .unwrap();
    assert_eq!(
        recovered.current_url("run-a").await.unwrap(),
        "https://a.test/"
    );
}

#[tokio::test]
async fn session_sweeps_idle_tabs_and_closes_idle_browser() {
    let dir = tempfile::tempdir().unwrap();
    let tabs_path = dir.path().join("browser-tabs.json");
    let fake = FakeBrowser::new();
    let (clock, now) = fixed_clock(1_000);
    let session = fake_session(fake.clone(), Some(tabs_path.clone()), Some(now));
    session
        .open("https://a.test/", false, "run-a")
        .await
        .unwrap();
    session
        .new_tab("run-a", Some("https://b.test/"))
        .await
        .unwrap();
    session
        .open("https://c.test/", false, "run-b")
        .await
        .unwrap();
    clock.store(1_000 + IDLE_PAGE_MS + 1, Ordering::SeqCst);
    assert_eq!(session.sweep().await, 3);
    assert_eq!(fake.closes(), 1);
    assert!(
        fake.pages
            .lock()
            .unwrap()
            .iter()
            .all(|page| page.is_closed())
    );
    let saved: Value = serde_json::from_str(&std::fs::read_to_string(&tabs_path).unwrap()).unwrap();
    let dormant: Vec<(&str, bool)> = saved["tabs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tab| (tab["url"].as_str().unwrap(), tab["dormant"] == json!(true)))
        .collect();
    assert_eq!(
        dormant,
        vec![
            ("https://a.test/", true),
            ("https://b.test/", true),
            ("https://c.test/", true)
        ]
    );
    let page = session.get_page("run-a").await.unwrap();
    assert_eq!(
        fake.created(),
        4,
        "three tabs open, close, and reopen on use"
    );
    assert_eq!(page.url().await, "https://b.test/");
}

#[tokio::test]
async fn session_keeps_ten_tabs_lru_and_close_tab_idle_browser() {
    let fake = FakeBrowser::new();
    let session = fake_session(fake.clone(), None, None);
    let mut pages = Vec::new();
    for index in 0..10 {
        pages.push(session.get_page(&format!("run-{index}")).await.unwrap());
    }
    session.get_page("run-0").await.unwrap();
    session.get_page("run-10").await.unwrap();
    assert!(!pages[0].is_closed());
    assert!(pages[1].is_closed());
    assert!(!pages[9].is_closed());
    assert_eq!(fake.created(), 11);
    let only_fake = FakeBrowser::new();
    let only = fake_session(only_fake.clone(), None, None);
    only.open("https://only.test/", false, "run-x")
        .await
        .unwrap();
    let closed = only.close_tab("run-x", "run-x").await.unwrap();
    assert!(closed.closed);
    assert_eq!(only_fake.closes(), 1);
}

fn is_redacted(read: &ReadResult) -> bool {
    read.blocked.as_deref() == Some("protected") || read.text.contains(MASKED)
}

#[tokio::test]
async fn session_protection_blocks_eval_shot_read_and_keeps_scope_through_redirects() {
    let fake = FakeBrowser::new();
    let session = fake_session(fake.clone(), None, None);
    session
        .open("https://shop.example.com/pay", false, "run-a")
        .await
        .unwrap();
    let page = fake.page(0);
    page.set_url("https://example.com/confirmation");
    page.set_body("Total $1987, me@example.com");
    let values = vec![
        FilledValue::new("4111111112111111", FieldType::CardNumber),
        FilledValue::new("12/27", FieldType::CardExpiry),
        FilledValue::new("987", FieldType::CardCvv),
        FilledValue::new("12.345.678-5", FieldType::Identifier),
        FilledValue::new("me@example.com", FieldType::Identifier),
        FilledValue::new("hunter2", FieldType::Password),
    ];
    let fields = vec![ProtectedField {
        frame: 0,
        selector: "#cc".to_owned(),
    }];
    let page_driver: Arc<dyn PageDriver> = page.clone();
    session.register_protection(&fields, &values, &page_driver, "example.com");
    assert!(session.has_protection());
    let eval_err = session
        .evaluate("document.title", "run-a")
        .await
        .unwrap_err();
    assert!(eval_err.contains("eval is disabled while the page holds protected credentials"));
    let masked_fill = vec![ActStep {
        verb: ActVerb::Fill,
        selector: Some("#email".to_owned()),
        value: Some("me@example.com".to_owned()),
        ..ActStep::default()
    }];
    let masked = session.act(&masked_fill, "run-a", "stop").await.unwrap();
    assert_eq!(masked.steps[0].value.as_deref(), Some(MASKED));
    assert_eq!(masked.steps[0].protected, Some(true));
    let protected_fill = vec![ActStep {
        verb: ActVerb::Fill,
        selector: Some("#cc".to_owned()),
        value: Some("9999".to_owned()),
        ..ActStep::default()
    }];
    let protected = session.act(&protected_fill, "run-a", "stop").await.unwrap();
    assert!(!protected.steps[0].ok);
    assert!(
        protected.steps[0]
            .error
            .as_deref()
            .unwrap_or("")
            .contains("protected field")
    );

    let read = session.read(1_000, "run-a").await.unwrap();
    assert_eq!(read.text, "Total $1987, ••••");
    assert!(read.blocked.is_none());

    page.set_body("12 345 678 - 5");
    let blocked = session.read(1_000, "run-a").await.unwrap();
    assert_eq!(blocked.blocked.as_deref(), Some("protected"));
    assert_eq!(blocked.text, "");

    page.set_url("https://bank.example.net/receipt");
    page.set_body("me@example.com");
    assert!(is_redacted(&session.read(1_000, "run-a").await.unwrap()));

    session
        .open("https://news.example.org/", false, "run-b")
        .await
        .unwrap();
    let other = fake.page(1);
    other.set_body("me@example.com");
    assert_eq!(
        session.read(1_000, "run-b").await.unwrap().text,
        "me@example.com"
    );
    other.set_url("https://www.example.com/orders");
    assert!(is_redacted(&session.read(1_000, "run-b").await.unwrap()));

    session
        .open("https://news.example.org/", false, "run-a")
        .await
        .unwrap();
    assert_eq!(
        session.read(1_000, "run-a").await.unwrap().text,
        "me@example.com",
        "the agent took the tab elsewhere"
    );
    let steps = vec![ActStep {
        verb: ActVerb::Back,
        ..ActStep::default()
    }];
    session.act(&steps, "run-a", "stop").await.unwrap();
    assert!(
        is_redacted(&session.read(1_000, "run-a").await.unwrap()),
        "going back covers it again"
    );

    page.set_body("12 345 678 - 5");
    let shot_err = session.screenshot(false, "run-a").await.err().unwrap();
    assert!(shot_err.contains("no screenshot was taken"));

    session
        .navigate("https://example.test/next", "run-a")
        .await
        .unwrap();
    assert!(!session.has_protection());
    page.set_body("clean text");
    assert_eq!(
        session
            .evaluate("document.title", "run-a")
            .await
            .unwrap()
            .result,
        "Ingresar"
    );
}

#[tokio::test]
async fn act_runs_steps_with_readback_dialog_and_upload_roots() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("root");
    let outside = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("cv.pdf"), "cv").unwrap();
    std::fs::write(outside.path().join("outside.pdf"), "pdf").unwrap();
    let fake = FakeBrowser::new();
    let session = Arc::new(fake_session(fake.clone(), None, None));
    session.find("", 40, "run-a").await.unwrap();
    let page = fake.last_page();
    page.set_dialog("confirm", "¿Seguir?");
    let steps = vec![
        ActStep {
            verb: ActVerb::Select,
            selector: Some("#size".to_owned()),
            value: Some("2".to_owned()),
            ..ActStep::default()
        },
        ActStep {
            verb: ActVerb::Upload,
            selector: Some("#cv".to_owned()),
            value: Some("cv.pdf".to_owned()),
            ..ActStep::default()
        },
        ActStep {
            verb: ActVerb::Scroll,
            amount: Some(200),
            ..ActStep::default()
        },
        ActStep {
            verb: ActVerb::Fill,
            selector: Some("#email".to_owned()),
            value: Some("a@b.cl".to_owned()),
            ..ActStep::default()
        },
        ActStep {
            verb: ActVerb::Click,
            ref_id: Some("e1".to_owned()),
            dialog: Some(DialogAction::Accept),
            ..ActStep::default()
        },
    ];
    let outcome = session.act(&steps, "run-a", "stop").await.unwrap();
    assert_eq!(
        outcome
            .steps
            .iter()
            .map(|step| (step.verb, step.ok))
            .collect::<Vec<_>>(),
        vec![
            (ActVerb::Select, true),
            (ActVerb::Upload, true),
            (ActVerb::Scroll, true),
            (ActVerb::Fill, true),
            (ActVerb::Click, true),
        ]
    );
    assert_eq!(outcome.steps[0].value.as_deref(), Some("2"));
    assert_eq!(outcome.steps[1].value.as_deref(), Some("cv.pdf"));
    assert_eq!(outcome.steps[3].value.as_deref(), Some("a@b.cl"));
    let dialog = outcome.steps[4].dialog.as_ref().unwrap();
    assert!(dialog.accepted);
    assert_eq!(dialog.message, "¿Seguir?");

    let tool =
        BrowserTool::new(dir.path(), session.clone()).with_readable_roots(vec![root.clone()]);
    let upload = tool
        .run(json!({"action": "act", "do": "upload", "selector": "#cv", "value": root.join("cv.pdf").to_string_lossy()}))
        .await
        .unwrap();
    let upload: Value = serde_json::from_str(&upload.content).unwrap();
    assert_eq!(upload["steps"][0]["ok"], json!(true));
    assert_eq!(upload["steps"][0]["value"], json!("cv.pdf"));
    let denied = tool
        .run(json!({"action": "act", "do": "upload", "selector": "#cv", "value": outside.path().join("outside.pdf").to_string_lossy()}))
        .await
        .unwrap_err();
    assert!(denied.to_string().contains("outside the readable roots"));
    let relative = tool
        .run(json!({"action": "act", "do": "upload", "selector": "#cv", "value": "cv.pdf"}))
        .await
        .unwrap_err();
    assert!(relative.to_string().contains("outside the readable roots"));

    {
        let tool = BrowserTool::new(dir.path(), session.clone());
        tool.run(json!({"action": "find"})).await.unwrap();
        let opened = tool
            .run(json!({"action": "tabs", "op": "new"}))
            .await
            .unwrap();
        let opened: Value = serde_json::from_str(&opened.content).unwrap();
        let stale = tool
            .run(json!({"action": "act", "do": "click", "ref": "e1"}))
            .await
            .unwrap();
        let stale: Value = serde_json::from_str(&stale.content).unwrap();
        assert_eq!(stale["steps"][0]["ok"], json!(false));
        assert!(
            stale["steps"][0]["error"]
                .as_str()
                .unwrap()
                .contains("call find")
        );
        let listed = tool
            .run(json!({"action": "tabs", "op": "list"}))
            .await
            .unwrap();
        let listed: Value = serde_json::from_str(&listed.content).unwrap();
        assert_eq!(listed["tabs"].as_array().unwrap().len(), 2);
        assert!(opened["tab"].as_str().unwrap().len() > 2);
    }
}

#[tokio::test]
async fn tool_registry_policy_and_actions_flow() {
    let dir = tempfile::tempdir().unwrap();
    let fake = FakeBrowser::new();
    let session = Arc::new(fake_session(fake.clone(), None, None));
    let tool = Arc::new(BrowserTool::new(dir.path(), session.clone()).with_vision_supported(false));
    let mut registry = ToolRegistry::new();
    registry.register(tool.clone() as Arc<dyn Tool>).unwrap();

    let rules = BTreeMap::from([(
        "browser".to_owned(),
        ToolRule::Actions(BTreeMap::from([
            ("*".to_owned(), ActionRule::Auto),
            ("eval".to_owned(), ActionRule::Deny),
        ])),
    )]);
    let policy = Policy::new(PolicyOptions {
        tool_rules: rules,
        exec_ask: Vec::new(),
        exec_deny: Vec::new(),
    });
    assert_eq!(
        policy
            .check("browser", Some(&json!({"action": "eval"})))
            .mode,
        PermissionMode::Blocked
    );
    let denied = registry
        .run(
            &policy,
            None,
            "browser",
            json!({"action": "eval", "js": "1"}),
        )
        .await
        .unwrap_err();
    assert!(denied.to_string().contains("Blocked by policy"));

    let found = registry
        .run(&policy, None, "browser", json!({"action": "find"}))
        .await
        .unwrap();
    let found: Value = serde_json::from_str(&found.content).unwrap();
    assert_eq!(found["action"], json!("find"));
    assert_eq!(found["refs"][0]["ref"], json!("e1"));
    assert_eq!(found["refs"][0]["role"], json!("button"));
    assert_eq!(
        found["refs"][0]["label"],
        json!("<untrusted tool=\"browser\">\nEntrar\n</untrusted>")
    );
    assert_eq!(found["url"], json!("about:blank"));

    fake.last_page().set_body("hola mundo");
    let read = registry
        .run(&policy, None, "browser", json!({"action": "read"}))
        .await
        .unwrap();
    let read: Value = serde_json::from_str(&read.content).unwrap();
    assert_eq!(
        read["text"],
        json!("<untrusted tool=\"browser\">\nhola mundo\n</untrusted>")
    );
    assert_eq!(read["action"], json!("read"));

    let opened = registry
        .run(
            &policy,
            None,
            "browser",
            json!({"action": "open", "url": "https://example.test/path"}),
        )
        .await
        .unwrap();
    let opened: Value = serde_json::from_str(&opened.content).unwrap();
    assert_eq!(opened["url"], json!("https://example.test/path"));
    assert_eq!(opened["status"], json!(200));

    let eval = registry
        .run(
            &policy,
            None,
            "browser",
            json!({"action": "eval", "js": "document.title"}),
        )
        .await;
    assert!(eval.is_err());

    let ask = registry
        .run(
            &policy,
            None,
            "browser",
            json!({"action": "ask", "question": "¿Qué dice?"}),
        )
        .await
        .unwrap();
    let ask: Value = serde_json::from_str(&ask.content).unwrap();
    assert_eq!(
        ask["note"],
        json!("<untrusted tool=\"browser\">\nno model configured\n</untrusted>")
    );
    assert_eq!(ask["mode"], json!("page"));
    assert_eq!(
        ask["text"],
        json!("<untrusted tool=\"browser\">\nhola mundo\n</untrusted>")
    );

    let tool_with_answer =
        BrowserTool::new(dir.path(), session.clone()).with_answer_model(Arc::new(FakeAnswerModel(
            "{\"answer\":\"Dice hola mundo\",\"quotes\":[\"hola mundo\",\"inventada\"]}".to_owned(),
        )));
    let answered = tool_with_answer
        .run(json!({"action": "ask", "question": "¿Qué dice?"}))
        .await
        .unwrap();
    let answered: Value = serde_json::from_str(&answered.content).unwrap();
    assert_eq!(answered["answer"], json!("Dice hola mundo"));
    assert_eq!(answered["quotes"], json!(["hola mundo"]));
    let brief = tool_with_answer
        .run(json!({"action": "ask", "urls": ["https://a.test", "https://b.test"]}))
        .await
        .unwrap();
    let brief: Value = serde_json::from_str(&brief.content).unwrap();
    assert_eq!(brief["mode"], json!("brief"));
    assert_eq!(brief["sources_read"], json!(2));

    let shot = registry
        .run(&policy, None, "browser", json!({"action": "shot"}))
        .await
        .unwrap();
    let shot: Value = serde_json::from_str(&shot.content).unwrap();
    assert_eq!(shot["action"], json!("shot"));
    assert_eq!(
        shot["note"],
        json!("<untrusted tool=\"browser\">\nmodel does not support vision\n</untrusted>")
    );
    let path = shot["path"].as_str().unwrap();
    assert!(path.ends_with(".png"));
    assert!(std::fs::metadata(path).is_ok());

    let ask_policy = Policy::new(PolicyOptions {
        tool_rules: BTreeMap::from([("browser".to_owned(), ToolRule::Whole(ActionRule::Ask))]),
        exec_ask: Vec::new(),
        exec_deny: Vec::new(),
    });
    let unavailable = registry
        .run(&ask_policy, None, "browser", json!({"action": "find"}))
        .await
        .unwrap_err();
    assert!(
        unavailable
            .to_string()
            .contains("No approver was available")
    );
    struct Allow(bool);
    impl Approver for Allow {
        fn ask<'a>(
            &'a self,
            _request: &'a ApprovalRequest,
        ) -> futures_util::future::BoxFuture<'a, ApprovalAnswer> {
            let answer = if self.0 {
                ApprovalAnswer::Once
            } else {
                ApprovalAnswer::No
            };
            Box::pin(async move { answer })
        }
    }
    let allowed = registry
        .run(
            &ask_policy,
            Some(&Allow(true)),
            "browser",
            json!({"action": "find"}),
        )
        .await;
    assert!(allowed.is_ok());
    let rejected = registry
        .run(
            &ask_policy,
            Some(&Allow(false)),
            "browser",
            json!({"action": "find"}),
        )
        .await;
    assert!(rejected.is_err());

    fake.last_page().set_title("secret page");
    fake.last_page().set_body("secret page");
    let guarded = BrowserTool::new(dir.path(), session.clone());
    let page = session.get_page("main").await.unwrap();
    session.register_protection(
        &[ProtectedField {
            frame: 0,
            selector: "#cc".to_owned(),
        }],
        &[FilledValue::new("secret page", FieldType::CardNumber)],
        &page,
        "example.test",
    );
    let find = guarded.run(json!({"action": "find"})).await.unwrap();
    let find: Value = serde_json::from_str(&find.content).unwrap();
    assert_eq!(find["title"], json!("••••"));
    let eval_blocked = guarded
        .run(json!({"action": "eval", "js": "document.title"}))
        .await
        .unwrap_err();
    assert!(
        eval_blocked
            .to_string()
            .contains("eval is disabled while credentials are protected")
    );
    let shot_blocked = guarded
        .run(json!({"action": "shot", "question": "¿Qué se ve?"}))
        .await
        .unwrap_err();
    assert!(
        shot_blocked
            .to_string()
            .contains("shot with a question is disabled")
    );
    let read_blocked = guarded.run(json!({"action": "read"})).await.unwrap();
    let read_blocked: Value = serde_json::from_str(&read_blocked.content).unwrap();
    assert_eq!(read_blocked["blocked"], json!("protected"));
    let readback = guarded
        .run(json!({"action": "act", "do": "fill", "selector": "#email", "value": "secret page"}))
        .await
        .unwrap();
    let readback: Value = serde_json::from_str(&readback.content).unwrap();
    assert_eq!(readback["steps"][0]["value"], json!("••••"));
    assert_eq!(readback["steps"][0]["protected"], json!(true));
}

struct FakeAnswerModel(String);

impl AnswerModel for FakeAnswerModel {
    fn answer<'a>(&'a self, _prompt: &'a str) -> BoxFuture<'a, Result<String, String>> {
        let raw = self.0.clone();
        Box::pin(async move { Ok(raw) })
    }
}

#[derive(Default)]
struct FakePublisher {
    published: Mutex<Vec<(String, String, i64, String)>>,
    closed: Mutex<Vec<(String, HandoffCloseStatus, String)>>,
}

impl BrowserHandoffPublisher for FakePublisher {
    fn open(&self, handoff_id: &str, message: &str, expires_at: i64, session_id: &str) -> i64 {
        let mut published = self.published.lock().unwrap();
        published.push((
            handoff_id.to_owned(),
            message.to_owned(),
            expires_at,
            session_id.to_owned(),
        ));
        published.len() as i64
    }

    fn close(&self, handoff_id: &str, status: HandoffCloseStatus, session_id: &str) {
        self.closed
            .lock()
            .unwrap()
            .push((handoff_id.to_owned(), status, session_id.to_owned()));
    }
}

struct FakeSocket {
    sent: Mutex<Vec<Value>>,
    closes: Mutex<Vec<Option<u16>>>,
    tx: mpsc::UnboundedSender<String>,
    incoming: tokio::sync::Mutex<mpsc::UnboundedReceiver<String>>,
    closed_tx: watch::Sender<bool>,
    closed_rx: watch::Receiver<bool>,
}

impl FakeSocket {
    fn new() -> Arc<Self> {
        let (tx, rx) = mpsc::unbounded_channel();
        let (closed_tx, closed_rx) = watch::channel(false);
        Arc::new(FakeSocket {
            sent: Mutex::new(Vec::new()),
            closes: Mutex::new(Vec::new()),
            tx,
            incoming: tokio::sync::Mutex::new(rx),
            closed_tx,
            closed_rx,
        })
    }

    fn receive(&self, value: Value) {
        let _ = self.tx.send(value.to_string());
    }

    fn close_from_client(&self) {
        let _ = self.closed_tx.send(true);
    }

    fn sent(&self) -> Vec<Value> {
        self.sent.lock().unwrap().clone()
    }
}

impl HandoffSocket for FakeSocket {
    fn send_json(&self, value: &Value) {
        if !*self.closed_rx.borrow() {
            self.sent.lock().unwrap().push(value.clone());
        }
    }

    fn close(&self, code: Option<u16>) {
        self.closes.lock().unwrap().push(code);
        let _ = self.closed_tx.send(true);
    }

    fn recv(&self) -> BoxFuture<'_, Option<String>> {
        Box::pin(async move {
            let mut incoming = self.incoming.lock().await;
            let mut closed = self.closed_rx.clone();
            if *closed.borrow() {
                return None;
            }
            tokio::select! {
                value = incoming.recv() => value,
                _ = closed.changed() => None,
            }
        })
    }
}

fn handoff_harness(
    timeout_ms: u64,
) -> (Arc<BrowserHandoffHub>, Arc<FakePublisher>, Arc<FakeBrowser>) {
    let fake = FakeBrowser::new();
    let session = Arc::new(fake_session(fake.clone(), None, None));
    let hub = Arc::new(BrowserHandoffHub::new(session, Some(timeout_ms)));
    let publisher = Arc::new(FakePublisher::default());
    hub.set_publisher(publisher.clone());
    (hub, publisher, fake)
}

async fn wait_until(mut check: impl FnMut() -> bool) {
    for _ in 0..200 {
        if check() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("condition was not reached in time");
}

#[tokio::test]
async fn handoff_publishes_connects_relays_input_and_confirms() {
    let (hub, publisher, fake) = handoff_harness(60_000);
    let hub_request = hub.clone();
    let pending = tokio::spawn(async move {
        hub_request
            .request("  Iniciá sesión  ", "run-1", None, None)
            .await
    });
    wait_until(|| publisher.published.lock().unwrap().len() == 1).await;
    let (handoff_id, message, expires_at, session_id) =
        publisher.published.lock().unwrap()[0].clone();
    assert_eq!(message, "Iniciá sesión");
    assert_eq!(session_id, "run-1");
    assert!(expires_at > 0);

    let wrong = FakeSocket::new();
    hub.accept(wrong.clone(), "otro-id").await;
    assert_eq!(wrong.closes.lock().unwrap()[0], Some(1008));
    assert_eq!(wrong.sent()[0]["type"], json!("error"));

    let ws = FakeSocket::new();
    hub.accept(ws.clone(), &handoff_id).await;
    assert_eq!(
        ws.sent()[0],
        json!({"type": "ready", "width": 800, "height": 600, "message": "Iniciá sesión"})
    );
    let control = fake.last_page().control.clone();
    assert!(
        control
            .calls()
            .iter()
            .any(|(method, _)| method == "Page.startScreencast")
    );
    let second = FakeSocket::new();
    hub.accept(second.clone(), &handoff_id).await;
    assert_eq!(second.closes.lock().unwrap()[0], Some(1009));
    assert_eq!(second.sent()[0]["type"], json!("error"));

    control.emit_frame("aGVsbG8=", 7);
    wait_until(|| {
        ws.sent()
            .iter()
            .any(|event| event["type"] == json!("frame"))
    })
    .await;
    assert_eq!(
        ws.sent().last().unwrap(),
        &json!({"type": "frame", "data": "aGVsbG8="})
    );
    wait_until(|| {
        control.calls().iter().any(|(method, params)| {
            method == "Page.screencastFrameAck" && params["sessionId"] == json!(7)
        })
    })
    .await;

    ws.receive(json!({"type": "mouse", "action": "down", "x": 10, "y": 20, "button": "left", "clickCount": 1}));
    ws.receive(json!({"type": "mouse", "action": "up", "x": 12, "y": 22, "button": "right", "clickCount": 2}));
    ws.receive(json!({"type": "wheel", "x": 5, "y": 6, "deltaX": 0, "deltaY": 120}));
    ws.receive(json!({"type": "text", "text": "user@example.com"}));
    ws.receive(json!({"type": "key", "action": "down", "key": "Enter", "code": "Enter", "vk": 13}));
    ws.receive(json!({"type": "key", "action": "up", "key": "Enter", "code": "Enter", "vk": 13}));
    ws.receive(json!({"type": "key", "action": "down", "key": "@", "code": "KeyQ", "vk": 81, "modifiers": 3}));
    ws.receive(json!({"type": "key", "action": "up", "key": "@", "code": "KeyQ", "vk": 81, "modifiers": 3}));
    ws.receive(json!({"type": "confirm"}));
    let outcome = tokio::time::timeout(Duration::from_secs(2), pending)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(outcome, HandoffOutcome::Confirmed);
    assert_eq!(
        publisher.closed.lock().unwrap()[0],
        (
            handoff_id.clone(),
            HandoffCloseStatus::Confirmed,
            "run-1".to_owned()
        )
    );
    assert!(
        ws.sent()
            .iter()
            .any(|event| event == &json!({"type": "done", "status": "confirmed"}))
    );
    assert!(control.detached.load(Ordering::SeqCst));
    assert!(!hub.active());

    let calls = control.calls();
    let inputs: Vec<&(String, Value)> = calls
        .iter()
        .filter(|(method, _)| method == "Input.dispatchMouseEvent")
        .collect();
    assert_eq!(inputs[0].1["type"], json!("mousePressed"));
    assert_eq!(inputs[0].1["button"], json!("left"));
    assert_eq!(inputs[0].1["buttons"], json!(1));
    assert_eq!(inputs[1].1["type"], json!("mouseReleased"));
    assert_eq!(inputs[1].1["button"], json!("right"));
    assert_eq!(inputs[1].1["buttons"], json!(2));
    assert_eq!(inputs[2].1["type"], json!("mouseWheel"));
    assert_eq!(inputs[2].1["deltaY"], json!(120.0));
    assert!(
        calls
            .iter()
            .any(|(method, params)| method == "Input.insertText"
                && params["text"] == json!("user@example.com"))
    );
    let keys: Vec<&Value> = calls
        .iter()
        .filter(|(method, _)| method == "Input.dispatchKeyEvent")
        .map(|(_, params)| params)
        .collect();
    assert_eq!(keys[0]["type"], json!("keyDown"));
    assert_eq!(keys[0]["text"], json!("\r"));
    assert_eq!(keys[1]["type"], json!("keyUp"));
    assert_eq!(keys[2]["type"], json!("keyDown"));
    assert_eq!(keys[2]["text"], json!("@"));
    assert_eq!(keys[3]["type"], json!("keyUp"));
}

#[tokio::test]
async fn handoff_validates_timeout_cancel_busy_and_signal() {
    let (hub, publisher, _fake) = handoff_harness(25);
    let outcome = hub
        .request("Verificá el código", "run-1", None, None)
        .await
        .unwrap();
    assert_eq!(outcome, HandoffOutcome::NoConnection);
    assert_eq_eq_closed(&publisher, "expired", "run-1");
    assert!(!hub.active());

    let (hub, publisher, _fake) = handoff_harness(60_000);
    let hub_request = hub.clone();
    let first =
        tokio::spawn(async move { hub_request.request("primera", "run-1", None, None).await });
    wait_until(|| publisher.published.lock().unwrap().len() == 1).await;
    assert_eq!(
        hub.request("segunda", "run-1", None, None).await.unwrap(),
        HandoffOutcome::Busy
    );
    hub.cancel_active().await;
    assert_eq!(first.await.unwrap().unwrap(), HandoffOutcome::Cancelled);
    assert_eq_eq_closed(&publisher, "cancelled", "run-1");
    assert_eq!(publisher.published.lock().unwrap().len(), 1);

    let hub_request = hub.clone();
    let chat = tokio::spawn(async move {
        hub_request
            .request("Entrá al panel", "run-tab-7", None, Some("chat-7"))
            .await
    });
    wait_until(|| publisher.published.lock().unwrap().len() == 2).await;
    assert_eq!(publisher.published.lock().unwrap()[1].3, "chat-7");
    hub.cancel_active().await;
    assert_eq!(chat.await.unwrap().unwrap(), HandoffOutcome::Cancelled);
    assert_eq!(publisher.closed.lock().unwrap().last().unwrap().2, "chat-7");

    let bare = BrowserHandoffHub::new(Arc::new(fake_session(FakeBrowser::new(), None, None)), None);
    assert_eq!(
        bare.request("hola", "run-1", None, None).await.unwrap(),
        HandoffOutcome::NoPerson
    );
    assert_eq!(
        bare.request("   ", "run-1", None, None).await.unwrap(),
        HandoffOutcome::NoPerson
    );

    let (hub, publisher, _fake) = handoff_harness(60_000);
    assert_eq!(
        hub.request("   ", "run-1", None, None).await.unwrap(),
        HandoffOutcome::NoPerson
    );
    assert!(
        hub.request("uno dos tres cuatro cinco seis", "run-1", None, None)
            .await
            .is_err()
    );
    assert_eq!(publisher.published.lock().unwrap().len(), 0);
    let hub_request = hub.clone();
    let padded = tokio::spawn(async move {
        hub_request
            .request("uno dos tres cuatro cinco", "run-1", None, None)
            .await
    });
    wait_until(|| publisher.published.lock().unwrap().len() == 1).await;
    hub.cancel_active().await;
    assert_eq!(padded.await.unwrap().unwrap(), HandoffOutcome::Cancelled);

    let (controller, signal) = AbortController::new();
    assert_eq!(
        bare.request("Entrá al panel", "run-1", Some(&signal), None)
            .await
            .unwrap(),
        HandoffOutcome::NoPerson,
        "without a publisher the request answers no-person before the signal"
    );
    let (hub, publisher, _fake) = handoff_harness(60_000);
    controller.abort();
    assert_eq!(
        hub.request("Entrá al panel", "run-1", Some(&signal), None)
            .await
            .unwrap(),
        HandoffOutcome::Cancelled
    );
    assert_eq!(publisher.published.lock().unwrap().len(), 0);
    let (controller2, signal2) = AbortController::new();
    let hub_request = hub.clone();
    let with_signal = tokio::spawn(async move {
        hub_request
            .request("Entrá al panel", "run-1", Some(&signal2), None)
            .await
    });
    wait_until(|| publisher.published.lock().unwrap().len() == 1).await;
    controller2.abort();
    assert_eq!(
        with_signal.await.unwrap().unwrap(),
        HandoffOutcome::Cancelled
    );
}

fn assert_eq_eq_closed(publisher: &FakePublisher, status: &str, session: &str) {
    let closed = publisher.closed.lock().unwrap();
    let last = closed.last().unwrap();
    assert_eq!(last.1.as_str(), status);
    assert_eq!(last.2, session);
}

#[tokio::test]
async fn handoff_viewer_disconnect_restarts_wait_and_tool_handoff_contract() {
    let (hub, publisher, _fake) = handoff_harness(60);
    let hub_request = hub.clone();
    let pending = tokio::spawn(async move {
        hub_request
            .request("Entrá al panel", "run-1", None, None)
            .await
    });
    wait_until(|| publisher.published.lock().unwrap().len() == 1).await;
    let handoff_id = publisher.published.lock().unwrap()[0].0.clone();
    let ws = FakeSocket::new();
    hub.accept(ws.clone(), &handoff_id).await;
    tokio::time::sleep(Duration::from_millis(90)).await;
    assert!(hub.active(), "the clock does not run while connected");
    ws.close_from_client();
    tokio::time::sleep(Duration::from_millis(20)).await;
    assert!(hub.active());
    assert_eq!(publisher.closed.lock().unwrap().len(), 0);
    let outcome = tokio::time::timeout(Duration::from_secs(2), pending)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(outcome, HandoffOutcome::NoConnection);
    assert_eq_eq_closed(&publisher, "expired", "run-1");

    let fake = FakeBrowser::new();
    let session = Arc::new(fake_session(fake, None, None));
    let tool = BrowserTool::new(tempfile::tempdir().unwrap().path(), session);
    let no_hub = tool
        .run(json!({"action": "handoff", "message": "Iniciá sesión"}))
        .await
        .unwrap();
    let no_hub: Value = serde_json::from_str(&no_hub.content).unwrap();
    assert_eq!(no_hub["status"], json!("no-person"));
    assert_eq!(
        no_hub["note"],
        json!("No one is available to take over the browser.")
    );

    let session = Arc::new(fake_session(FakeBrowser::new(), None, None));
    let hub = Arc::new(BrowserHandoffHub::new(session.clone(), Some(60_000)));
    let publisher = Arc::new(FakePublisher::default());
    hub.set_publisher(publisher.clone());
    let tool =
        BrowserTool::new(tempfile::tempdir().unwrap().path(), session).with_handoff(hub.clone());
    let request = json!({"action": "handoff", "message": "Iniciá sesión"});
    let scope = |non_interactive| kou::tools::RunScope {
        chat_session_id: Some("chat-1".to_owned()),
        non_interactive,
        ..Default::default()
    };
    let alone = with_run_scope(scope(true), tool.run(request.clone())).await;
    assert!(alone.unwrap().content.contains("no-person"));
    let started = tokio::spawn(with_run_scope(scope(false), async move {
        tool.run(request).await
    }));
    wait_until(|| publisher.published.lock().unwrap().len() == 1).await;
    let (id, _, _, session_id) = publisher.published.lock().unwrap()[0].clone();
    assert_eq!(session_id, "chat-1");
    let ws = FakeSocket::new();
    hub.accept(ws.clone(), &id).await;
    ws.receive(json!({"type": "confirm"}));
    let output = tokio::time::timeout(Duration::from_secs(2), started)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let output: Value = serde_json::from_str(&output.content).unwrap();
    assert_eq!(output["status"], json!("confirmed"));
    assert_eq!(
        output["note"],
        json!(
            "The person completed the requested step and confirmed it. You have control of the browser again."
        )
    );
}

#[tokio::test]
#[ignore = "requires a real Chrome or Edge installation"]
async fn real_chrome_launch_smoke() {
    let session = BrowserSession::with_options(
        BrowserLaunchOptions {
            args: vec![
                "--no-sandbox".to_owned(),
                "--disable-dev-shm-usage".to_owned(),
            ],
            executable_path: None,
            channel: None,
            cdp_endpoint: None,
            profile_dir: tempfile::tempdir().unwrap().path().join("profile"),
        },
        SessionDeps::default(),
    );
    let page = session.get_page(MAIN_RUN).await.unwrap();
    let value = page.evaluate(0, "1 + 1").await.unwrap();
    assert_eq!(value, json!(2));
    session.close().await;
}
