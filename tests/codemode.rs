// Codemode: the JavaScript sandbox, its host bridge, fixed limits, and the tool gated by policy.
use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use futures_util::future::BoxFuture;
use kou::codemode::{
    CodemodeCatalogEntry, CodemodeExternalTool, CodemodeInput, CodemodeManifest, CodemodeOptions,
    CodemodeTool, RunLimits, ScriptHost, ScriptOutcome, build_catalog, describe_catalog,
    list_catalog,
};
use kou::llm::loop_bounds::PausableLimit;
use kou::tools::{
    ActionRule, Policy, PolicyOptions, Tool, ToolError, ToolOutput, ToolRegistry, ToolRule,
};
use serde_json::{Value, json};

fn manifest(core: &[&str], servers: &[(&str, &[&str])]) -> CodemodeManifest {
    CodemodeManifest {
        core: core.iter().map(|name| (*name).to_owned()).collect(),
        servers: servers
            .iter()
            .map(|(server, tools)| {
                let tools = tools.iter().map(|tool| (*tool).to_owned()).collect();
                ((*server).to_owned(), tools)
            })
            .collect(),
    }
}

fn quick_limits() -> RunLimits {
    RunLimits {
        timeout: Duration::from_secs(5),
        ..RunLimits::default()
    }
}

/// Runs a script whose host answers every call on the spot.
fn run_script(
    code: &str,
    manifest: &CodemodeManifest,
    limits: &RunLimits,
    host: impl Fn(&str) -> Result<Value, String> + Send + 'static,
) -> ScriptOutcome {
    let (tx, answers) = std::sync::mpsc::channel();
    let host = ScriptHost {
        call: Box::new(move |id, request| {
            let _ = tx.send((id, host(&request)));
        }),
        answers,
        limit: PausableLimit::new(limits.timeout),
        stop: Arc::default(),
    };
    kou::codemode::run_script(code, manifest, limits, host)
}

fn unexpected_host(_request: &str) -> Result<Value, String> {
    Err("unexpected host call".to_owned())
}

#[test]
fn script_chains_core_and_external_tools_through_the_json_bridge() {
    let outcome = run_script(
        r#"
log("start", { n: 4 });
const data = await tools.srv.lookup({ q: "all" });
const file = await tools.read({ path: "note.txt" });
return { data, file };
"#,
        &manifest(&["read"], &[("srv", &["lookup"])]),
        &quick_limits(),
        |request: &str| -> Result<Value, String> {
            let parsed: Value = serde_json::from_str(request).map_err(|e| e.to_string())?;
            match parsed["kind"].as_str() {
                Some("mcp") => {
                    assert_eq!(parsed["args"], json!([{"q": "all"}]));
                    Ok(json!({"temp": 20}))
                }
                Some("core") => {
                    assert_eq!(parsed["args"], json!([{"path": "note.txt"}]));
                    Ok(json!("content:note.txt"))
                }
                _ => Err(format!("unexpected call: {request}")),
            }
        },
    );
    assert!(outcome.ok, "{:?}", outcome.error);
    let expected = json!({"data": {"temp": 20}, "file": "content:note.txt"});
    assert_eq!(outcome.value, Some(expected));
    assert_eq!(outcome.logs, "start {\"n\":4}");
    let unknown = run_script(
        "return await tools.nope.x({});",
        &manifest(&[], &[]),
        &quick_limits(),
        unexpected_host,
    );
    assert!(!unknown.ok);
    assert!(
        unknown
            .error
            .as_deref()
            .is_some_and(|error| error.contains("Unknown core tool or server 'nope'")),
        "{:?}",
        unknown.error
    );
    let rejected = run_script(
        "return await tools.read({ path: 'x' });",
        &manifest(&["read"], &[]),
        &quick_limits(),
        |_request: &str| -> Result<Value, String> { Err("read is unavailable".to_owned()) },
    );
    assert!(
        !rejected.ok
            && rejected
                .error
                .as_deref()
                .is_some_and(|error| error.contains("Error: read is unavailable")),
        "{:?}",
        rejected.error
    );
}

#[test]
fn syntax_runtime_and_serialization_errors_are_structured_failures() {
    let empty = manifest(&[], &[]);
    let limits = quick_limits();
    let syntax = run_script("return (", &empty, &limits, unexpected_host);
    assert!(
        !syntax.ok
            && syntax
                .error
                .as_deref()
                .is_some_and(|error| error.contains("SyntaxError")),
        "{:?}",
        syntax.error
    );
    assert!(syntax.value.is_none() && syntax.result_json.is_none());
    let thrown = run_script(
        r#"log("before"); throw new Error("boom");"#,
        &empty,
        &limits,
        unexpected_host,
    );
    assert!(
        !thrown.ok
            && thrown
                .error
                .as_deref()
                .is_some_and(|error| error.contains("Error: boom")),
        "{:?}",
        thrown.error
    );
    assert_eq!(thrown.logs, "before");
    let cyclic = run_script(
        "const value = {}; value.self = value; return value;",
        &empty,
        &limits,
        unexpected_host,
    );
    assert!(
        !cyclic.ok
            && cyclic
                .error
                .as_deref()
                .is_some_and(|error| error.contains("not JSON-serializable")),
        "{:?}",
        cyclic.error
    );
}

#[test]
fn timeout_interrupts_infinite_loops_and_keeps_logs() {
    let empty = manifest(&[], &[]);
    let limits = RunLimits {
        timeout: Duration::from_millis(150),
        ..RunLimits::default()
    };
    let started = Instant::now();
    let direct = run_script("while (true) {}", &empty, &limits, unexpected_host);
    let message = direct.error.as_deref().unwrap_or("");
    assert!(
        direct.timeout
            && !direct.ok
            && message.contains("exceeded its")
            && message.contains("limit")
    );
    assert!(started.elapsed() < Duration::from_secs(5));
    let delayed = run_script(
        r#"log("before"); await Promise.resolve(); while (true) {}"#,
        &empty,
        &limits,
        unexpected_host,
    );
    assert!(!delayed.ok && delayed.timeout, "{:?}", delayed.error);
    assert_eq!(delayed.logs, "before");
}

#[tokio::test]
async fn a_script_waits_for_several_tools_at_once_and_is_cut_when_one_never_answers() {
    let together = Arc::new(tokio::sync::Barrier::new(2));
    let host = move |request: String| -> BoxFuture<'static, Result<Value, String>> {
        let together = together.clone();
        Box::pin(async move {
            if request.contains("stuck") {
                std::future::pending::<()>().await;
            }
            together.wait().await;
            Ok(json!("done"))
        })
    };
    let tool = CodemodeTool::new(CodemodeOptions {
        catalog: Arc::new(Vec::new),
        core_tools: Arc::new(|| vec!["read".to_owned()]),
        host: Arc::new(host),
        timeout: Some(Duration::from_millis(1500)),
        spill_dir: None,
    });
    let run = |code: &str| tool.run(json!({"action": "run", "code": code}));
    let both = run("return await Promise.all([tools.read({}), tools.read({})]);")
        .await
        .unwrap();
    assert!(
        both.content.contains(r#"[\"done\",\"done\"]"#),
        "{}",
        both.content
    );
    let stuck = run("return await tools.read({ path: 'stuck' });")
        .await
        .unwrap();
    assert!(stuck.content.contains("exceeded its"), "{}", stuck.content);
}

#[test]
fn sandbox_has_no_require_process_or_filesystem_globals() {
    let outcome = run_script(
        r#"
const names = ["require", "process", "fs", "module", "exports", "Buffer", "fetch", "XMLHttpRequest", "WebSocket"];
let safe = true;
for (const name of names) safe = safe && typeof globalThis[name] === "undefined";
let fsAccess = "blocked";
try { require("fs"); fsAccess = "exposed"; } catch (e) { fsAccess = "blocked"; }
return { safe, fsAccess };
"#,
        &manifest(&[], &[]),
        &quick_limits(),
        unexpected_host,
    );
    assert!(outcome.ok, "{:?}", outcome.error);
    assert_eq!(
        outcome.value,
        Some(json!({"safe": true, "fsAccess": "blocked"}))
    );
}

struct ReadTool {
    calls: Arc<AtomicUsize>,
}

impl Tool for ReadTool {
    fn name(&self) -> &str {
        "read"
    }

    fn description(&self) -> String {
        "Reads a note".to_owned()
    }

    fn parameters(&self) -> Value {
        json!({"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]})
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            self.calls.fetch_add(1, Ordering::SeqCst);
            let path = args.get("path").and_then(Value::as_str).unwrap_or("");
            Ok(ToolOutput::text(format!("content:{path}")))
        })
    }
}

fn policy_with(tool_rules: BTreeMap<String, ToolRule>) -> Policy {
    Policy::new(PolicyOptions {
        tool_rules,
        ..PolicyOptions::default()
    })
}

fn codemode_with_registry(
    registry: Arc<ToolRegistry>,
    policy: Policy,
    catalog: Vec<CodemodeCatalogEntry>,
    core: Vec<&str>,
) -> CodemodeTool {
    let core_names: Vec<String> = core.into_iter().map(str::to_owned).collect();
    let host_registry = Arc::clone(&registry);
    let host_policy = policy.clone();
    let host = move |request: String| -> BoxFuture<'static, Result<Value, String>> {
        let registry = Arc::clone(&host_registry);
        let policy = host_policy.clone();
        Box::pin(async move {
            let request: Value = serde_json::from_str(&request)
                .map_err(|_| "codemode host call was not valid JSON".to_owned())?;
            if request.get("kind").and_then(Value::as_str) != Some("core") {
                return Err(format!("unexpected host call: {request}"));
            }
            let name = request
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let args = request
                .get("args")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if args.len() > 1 {
                return Err(format!("Call tools.{name} with one object argument."));
            }
            let input = args.into_iter().next().unwrap_or_else(|| json!({}));
            let output = registry
                .run(&policy, None, &name, input)
                .await
                .map_err(|error| error.to_string())?;
            Ok(Value::String(output.content))
        })
    };
    CodemodeTool::new(CodemodeOptions {
        catalog: Arc::new(move || catalog.clone()),
        core_tools: Arc::new(move || core_names.clone()),
        host: Arc::new(host),
        timeout: Some(Duration::from_secs(5)),
        spill_dir: None,
    })
}

async fn run_codemode(
    outer: &ToolRegistry,
    policy: Policy,
    code: &str,
) -> Result<ToolOutput, ToolError> {
    let args = json!({"action": "run", "code": code});
    outer.run(&policy, None, "codemode", args).await
}

#[tokio::test]
async fn codemode_tool_gates_inner_and_outer_calls_through_registry_and_policy() {
    let calls = Arc::new(AtomicUsize::new(0));
    let mut registry = ToolRegistry::new();
    registry
        .register(Arc::new(ReadTool {
            calls: Arc::clone(&calls),
        }))
        .unwrap();
    let registry = Arc::new(registry);
    let code = r#"return await tools.read({ path: "note.txt" });"#;

    let allowed = codemode_with_registry(
        Arc::clone(&registry),
        policy_with(BTreeMap::new()),
        Vec::new(),
        vec!["read", "send_message"],
    );
    let mut outer = ToolRegistry::new();
    outer.register(Arc::new(allowed)).unwrap();
    let output = run_codemode(&outer, policy_with(BTreeMap::new()), code)
        .await
        .unwrap();
    let reply: Value = serde_json::from_str(&output.content).unwrap();
    assert_eq!(reply["ok"], json!(true), "{reply}");
    assert_eq!(
        reply["output"],
        json!("<untrusted tool=\"codemode\">\n\"content:note.txt\"\n</untrusted>")
    );
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    let excluded = run_codemode(
        &outer,
        policy_with(BTreeMap::new()),
        "return await tools.send_message({});",
    )
    .await
    .unwrap();
    let reply: Value = serde_json::from_str(&excluded.content).unwrap();
    assert_eq!(reply["ok"], json!(false));
    assert!(
        reply["error"]
            .as_str()
            .is_some_and(|error| error.contains("Unknown core tool or server 'send_message'")),
        "{reply}"
    );

    let mut rules = BTreeMap::new();
    rules.insert(
        "codemode".to_owned(),
        ToolRule::Actions(BTreeMap::from([("run".to_owned(), ActionRule::Deny)])),
    );
    assert!(
        run_codemode(&outer, policy_with(rules), code)
            .await
            .is_err()
    );
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    let denied_policy = policy_with(BTreeMap::from([(
        "read".to_owned(),
        ToolRule::Whole(ActionRule::Deny),
    )]));
    let denied = codemode_with_registry(
        Arc::clone(&registry),
        denied_policy.clone(),
        Vec::new(),
        vec!["read"],
    );
    let mut denied_outer = ToolRegistry::new();
    denied_outer.register(Arc::new(denied)).unwrap();
    let output = run_codemode(&denied_outer, policy_with(BTreeMap::new()), code)
        .await
        .unwrap();
    let reply: Value = serde_json::from_str(&output.content).unwrap();
    assert_eq!(reply["ok"], json!(false), "{reply}");
    assert!(
        reply["error"]
            .as_str()
            .is_some_and(|error| error.contains("Blocked by policy") && error.contains("read")),
        "{reply}"
    );
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

#[test]
fn codemode_catalog_normalizes_lists_filters_and_describes() {
    let external = |server: &str, name: &str, description: Option<&str>, read_only: bool| {
        CodemodeExternalTool {
            server: server.to_owned(),
            name: name.to_owned(),
            read_only,
            description: description.map(str::to_owned),
            input_schema: None,
            output_schema: None,
        }
    };
    let mut tools = vec![
        external(
            "My Server",
            "Get Weather",
            Some("Current weather for a city."),
            false,
        ),
        external(
            "My Server",
            "get-weather",
            Some("Colliding normalized name."),
            false,
        ),
        external("My Server", "get_prompt", Some("filtered"), false),
        external("read", "search", None, false),
        external("docs", "Search Pages", Some("Search the docs."), true),
    ];
    tools[0].input_schema =
        Some(json!({"type": "object", "properties": {"city": {"type": "string"}}}));
    tools[0].output_schema =
        Some(json!({"type": "object", "properties": {"temp": {"type": "number"}}}));
    let catalog = build_catalog(&tools);
    let names: Vec<&str> = catalog.iter().map(|entry| entry.name.as_str()).collect();
    assert_eq!(
        names,
        [
            "my_server.get_weather",
            "my_server.get_weather_2",
            "read_2.search",
            "docs.search_pages"
        ]
    );
    let list_input: CodemodeInput = serde_json::from_value(json!({"action": "list"})).unwrap();
    let listed = list_catalog(&catalog, &list_input);
    assert_eq!(listed["total"], 4);
    assert_eq!(
        listed["servers"],
        json!([
            {"name": "my_server", "tools": 2},
            {"name": "read_2", "tools": 1},
            {"name": "docs", "tools": 1}
        ])
    );
    let page_args = json!({"action": "list", "server": "my_server", "limit": 1, "offset": 1});
    let page_input: CodemodeInput = serde_json::from_value(page_args).unwrap();
    let page = list_catalog(&catalog, &page_input);
    assert_eq!(page["total"], 2);
    assert_eq!(page["tools"][0]["name"], "my_server.get_weather_2");
    let search_input: CodemodeInput =
        serde_json::from_value(json!({"action": "list", "query": "search"})).unwrap();
    let searched = list_catalog(&catalog, &search_input);
    assert_eq!(searched["tools"][0]["name"], "read_2.search");
    assert_eq!(searched["tools"][1]["readOnly"], json!(true));
    let described = describe_catalog(
        &catalog,
        Some(&[
            "my_server.get_weather".to_owned(),
            "docs".to_owned(),
            "nope".to_owned(),
        ]),
    )
    .unwrap();
    assert_eq!(described["tools"].as_array().unwrap().len(), 2);
    assert_eq!(
        described["tools"][0]["outputSchema"],
        json!({"type": "object", "properties": {"temp": {"type": "number"}}})
    );
    assert_eq!(described["missing"], json!(["nope"]));
    assert!(describe_catalog(&catalog, None).is_err());
}
