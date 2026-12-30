//! The `codemode` meta-tool: catalog actions and sandboxed script execution.
use std::collections::{BTreeMap, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures_util::StreamExt;
use futures_util::future::BoxFuture;
use futures_util::stream::FuturesUnordered;
use serde::Serialize;
use serde_json::{Value, json};

use crate::llm::loop_bounds::PausableLimit;
use crate::tools::{Tool, ToolError, ToolOutput};

use super::catalog::{CodemodeCatalogEntry, CodemodeInput, describe_catalog, list_catalog};
use super::constants::{
    CODEMODE_CORE_TOOL_NAMES, CODEMODE_MAX_CODE_CHARS, CODEMODE_MAX_CONCURRENCY,
    CODEMODE_MAX_OUTPUT_CHARS, CODEMODE_TIMEOUT_MS, CODEMODE_TOOL_NAME,
};
use super::protocol::CodemodeManifest;
use super::runtime::{RunLimits, ScriptHost, ScriptOutcome, run_script};

const CODEMODE_DESCRIPTION: &str = "Runs JavaScript in an isolated sandbox to discover, chain, filter and combine external tools (MCP servers and local scripts). \
External tools are not native: use `list` to see servers and their tools (optional `server`, `query`, `limit`, `offset`), \
`describe` to read input and output schemas for chosen tools (`tools: [\"server.tool\"]` or a server name), \
and `run` to execute code. `run` takes the body of an async function: call external tools as `await tools.<server>.<tool>(args)`, \
call available core tools as `await tools.<name>(args)` (including the browser, except its `handoff` action), log with `log(...)` or `console.log(...)`, and `return` a JSON-serializable result. \
The sandbox has a fixed 60-second limit and is not for long jobs; use bash and process_manage for those.";

/// Async executor for inner tool calls. A successful value becomes the tool's return value
/// inside the sandbox; an error rejects the awaited call with that message.
pub trait HostBridge: Send + Sync {
    fn call<'a>(&'a self, request: &'a str) -> BoxFuture<'a, Result<Value, String>>;
}

impl<F> HostBridge for F
where
    F: Fn(String) -> BoxFuture<'static, Result<Value, String>> + Send + Sync,
{
    fn call<'a>(&'a self, request: &'a str) -> BoxFuture<'a, Result<Value, String>> {
        (self)(request.to_owned())
    }
}

pub type CatalogSource = Arc<dyn Fn() -> Vec<CodemodeCatalogEntry> + Send + Sync>;
pub type CoreToolsSource = Arc<dyn Fn() -> Vec<String> + Send + Sync>;

pub struct CodemodeOptions {
    /// Snapshot of external tools visible in this scope, already normalized.
    pub catalog: CatalogSource,
    /// Tools available in this scope; only the core allowlist is exposed inside `run`.
    pub core_tools: CoreToolsSource,
    pub host: Arc<dyn HostBridge>,
    /// Test seam only: production always uses the fixed 60 s limit.
    pub timeout: Option<Duration>,
    /// Directory for outputs above the inline budget; defaults to truncating in place.
    pub spill_dir: Option<PathBuf>,
}

pub struct CodemodeTool {
    options: CodemodeOptions,
}

/// Ends the script when the call that runs it is cut.
#[derive(Default)]
struct StopOnDrop(Arc<AtomicBool>);

impl Drop for StopOnDrop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

static NEXT_SPILL_ID: AtomicU64 = AtomicU64::new(0);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RunReply {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    output: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    logs: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    truncated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    spill_path: Option<String>,
}

impl CodemodeTool {
    pub fn new(options: CodemodeOptions) -> Self {
        CodemodeTool { options }
    }

    fn manifest(&self) -> CodemodeManifest {
        let available = (self.options.core_tools)();
        let core: Vec<String> = CODEMODE_CORE_TOOL_NAMES
            .iter()
            .filter(|name| available.iter().any(|candidate| candidate == **name))
            .map(|name| (*name).to_owned())
            .collect();
        let mut servers: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for entry in (self.options.catalog)() {
            servers.entry(entry.server).or_default().push(entry.tool);
        }
        CodemodeManifest { core, servers }
    }

    async fn run_sandbox(&self, code: &str) -> Result<ScriptOutcome, ToolError> {
        let manifest = self.manifest();
        let limits = RunLimits {
            timeout: self
                .options
                .timeout
                .unwrap_or_else(|| Duration::from_millis(CODEMODE_TIMEOUT_MS)),
            ..RunLimits::default()
        };
        let limit = PausableLimit::new(limits.timeout);
        let (requests_tx, mut requests) = tokio::sync::mpsc::unbounded_channel();
        let (answers_tx, answers) = std::sync::mpsc::channel();
        let stop = StopOnDrop::default();
        let host = ScriptHost {
            call: Box::new(move |id, request| {
                let _ = requests_tx.send((id, request));
            }),
            answers,
            limit: limit.clone(),
            stop: stop.0.clone(),
        };
        let code = code.to_owned();
        let mut script =
            tokio::task::spawn_blocking(move || run_script(&code, &manifest, &limits, host));
        let mut queue = VecDeque::new();
        let mut calls = FuturesUnordered::new();
        let start = |(id, request): (u64, String)| {
            let answers = answers_tx.clone();
            let limit = limit.clone();
            async move {
                if let Some(answer) = limit.bound(self.options.host.call(&request)).await {
                    let _ = answers.send((id, answer));
                }
            }
        };
        let outcome = loop {
            while calls.len() < CODEMODE_MAX_CONCURRENCY
                && let Some(request) = queue.pop_front()
            {
                calls.push(start(request));
            }
            tokio::select! {
                Some(request) = requests.recv() => queue.push_back(request),
                Some(()) = calls.next() => {}
                outcome = &mut script => break outcome,
            }
        }
        .map_err(|error| ToolError::Failed(format!("codemode execution failed: {error}")))?;
        if outcome.ok {
            // A script may return without waiting for a call it already started.
            while calls.next().await.is_some() {}
        }
        Ok(outcome)
    }

    fn format_run(&self, outcome: &ScriptOutcome) -> Result<String, ToolError> {
        let logs = (!outcome.logs.is_empty()).then(|| outcome.logs.clone());
        if !outcome.ok {
            let reply = RunReply {
                ok: false,
                output: None,
                error: Some(
                    outcome
                        .error
                        .clone()
                        .unwrap_or_else(|| "codemode failed".to_owned()),
                ),
                logs,
                truncated: None,
                spill_path: None,
            };
            return Ok(serde_json::to_string(&reply)
                .unwrap_or_else(|_| r#"{"ok":false,"error":"codemode failed"}"#.to_owned()));
        }
        let result_json = outcome
            .result_json
            .clone()
            .unwrap_or_else(|| "null".to_owned());
        if result_json.chars().count() <= CODEMODE_MAX_OUTPUT_CHARS {
            let reply = RunReply {
                ok: true,
                output: Some(result_json),
                error: None,
                logs,
                truncated: None,
                spill_path: None,
            };
            return serde_json::to_string(&reply)
                .map_err(|error| ToolError::Failed(error.to_string()));
        }
        let inline = truncate_text(&result_json, CODEMODE_MAX_OUTPUT_CHARS);
        if let Some(directory) = &self.options.spill_dir {
            std::fs::create_dir_all(directory).map_err(|error| {
                ToolError::Failed(format!(
                    "could not create codemode spill directory: {error}"
                ))
            })?;
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|duration| duration.as_millis())
                .unwrap_or(0);
            let sequence = NEXT_SPILL_ID.fetch_add(1, Ordering::Relaxed);
            let path = directory.join(format!("output-{now}-{sequence}.json"));
            std::fs::write(&path, &result_json).map_err(|error| {
                ToolError::Failed(format!("could not save codemode output: {error}"))
            })?;
            let reply = RunReply {
                ok: true,
                output: Some(format!(
                    "{inline}\n[full output saved to {}]",
                    path.display()
                )),
                error: None,
                logs,
                truncated: Some(true),
                spill_path: Some(path.to_string_lossy().into_owned()),
            };
            return serde_json::to_string(&reply)
                .map_err(|error| ToolError::Failed(error.to_string()));
        }
        let reply = RunReply {
            ok: true,
            output: Some(format!("{inline}\n[output truncated]")),
            error: None,
            logs,
            truncated: Some(true),
            spill_path: None,
        };
        serde_json::to_string(&reply).map_err(|error| ToolError::Failed(error.to_string()))
    }

    async fn execute(&self, args: Value) -> Result<ToolOutput, ToolError> {
        let input: CodemodeInput = serde_json::from_value(args)
            .map_err(|error| ToolError::Failed(format!("invalid codemode arguments: {error}")))?;
        match input.action.as_str() {
            "list" => {
                if let Some(limit) = input.limit
                    && !(1..=100).contains(&limit)
                {
                    return Err(ToolError::Failed(
                        "limit must be between 1 and 100".to_owned(),
                    ));
                }
                if matches!(input.offset, Some(offset) if offset < 0) {
                    return Err(ToolError::Failed("offset must be 0 or greater".to_owned()));
                }
                let entries = (self.options.catalog)();
                Ok(json_output(list_catalog(&entries, &input)))
            }
            "describe" => {
                if matches!(&input.tools, Some(tools) if tools.len() > 50) {
                    return Err(ToolError::Failed(
                        "tools must contain at most 50 names".to_owned(),
                    ));
                }
                let entries = (self.options.catalog)();
                let described = describe_catalog(&entries, input.tools.as_deref())
                    .map_err(ToolError::Failed)?;
                Ok(json_output(described))
            }
            "run" => {
                let code = input
                    .code
                    .as_deref()
                    .filter(|code| !code.trim().is_empty())
                    .ok_or_else(|| ToolError::Failed("run requires code".to_owned()))?;
                if code.chars().count() > CODEMODE_MAX_CODE_CHARS {
                    return Err(ToolError::Failed("code is too long".to_owned()));
                }
                let outcome = self.run_sandbox(code).await?;
                Ok(ToolOutput::text(self.format_run(&outcome)?))
            }
            other => Err(ToolError::Failed(format!("unknown action: {other}"))),
        }
    }
}

impl Tool for CodemodeTool {
    fn name(&self) -> &str {
        CODEMODE_TOOL_NAME
    }

    fn description(&self) -> String {
        CODEMODE_DESCRIPTION.to_owned()
    }

    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["list", "describe", "run"],
                    "description": "What to do"
                },
                "server": {
                    "type": "string",
                    "description": "list: only tools of this normalized server name"
                },
                "query": {
                    "type": "string",
                    "description": "list: keyword filter over server, tool names and descriptions"
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 100,
                    "description": "list: maximum tools to return (default 50)"
                },
                "offset": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": 9007199254740991i64,
                    "description": "list: tools to skip (default 0)"
                },
                "tools": {
                    "type": "array",
                    "items": {"type": "string"},
                    "minItems": 1,
                    "maxItems": 50,
                    "description": "describe: names like \"server.tool\", or a server name for all its tools"
                },
                "code": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": CODEMODE_MAX_CODE_CHARS,
                    "description": "run: async function body; await tools.<server>.<tool>(args) or tools.<core>(args), return the JSON result"
                }
            },
            "required": ["action"]
        })
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move { self.execute(args).await })
    }
}

fn json_output(value: Value) -> ToolOutput {
    ToolOutput::text(serde_json::to_string(&value).unwrap_or_else(|_| "null".to_owned()))
}

fn truncate_text(text: &str, max_chars: usize) -> String {
    let count = text.chars().count();
    if count <= max_chars {
        return text.to_owned();
    }
    let head = max_chars * 2 / 5;
    let tail = max_chars - head;
    let removed = count - max_chars;
    let head_text: String = text.chars().take(head).collect();
    let tail_text: String = text.chars().skip(count - tail).collect();
    format!("{head_text}\n\n[...truncated {removed} chars...]\n\n{tail_text}")
}
