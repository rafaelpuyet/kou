//! JavaScript sandbox: one fresh runtime per run, JSON-only host bridge, fixed limits.
use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::time::Duration;

use rquickjs::context::EvalOptions;
use rquickjs::promise::PromiseState;
use rquickjs::{
    Context, Ctx, Error as JsError, Exception, Function, Promise, Runtime, Value as JsValue,
};
use serde_json::Value;

use super::bootstrap::bootstrap_source;
use super::constants::{
    CODEMODE_MAX_LOGS_CHARS, CODEMODE_MAX_RESULT_BYTES, CODEMODE_MEMORY_LIMIT_BYTES,
    CODEMODE_STACK_LIMIT_BYTES, CODEMODE_TIMEOUT_MS,
};
use super::logs::LogBuffer;
use super::protocol::{CodemodeManifest, HostEnvelope};
use crate::llm::loop_bounds::PausableLimit;

/// How often a script that waits for a tool looks at its limit.
const HOST_POLL: Duration = Duration::from_millis(100);

#[derive(Debug, Clone)]
pub struct RunLimits {
    pub timeout: Duration,
    pub memory_limit_bytes: usize,
    pub stack_limit_bytes: usize,
    pub max_result_bytes: usize,
    pub max_logs_chars: usize,
}

impl Default for RunLimits {
    fn default() -> Self {
        RunLimits {
            timeout: Duration::from_millis(CODEMODE_TIMEOUT_MS),
            memory_limit_bytes: CODEMODE_MEMORY_LIMIT_BYTES,
            stack_limit_bytes: CODEMODE_STACK_LIMIT_BYTES,
            max_result_bytes: CODEMODE_MAX_RESULT_BYTES,
            max_logs_chars: CODEMODE_MAX_LOGS_CHARS,
        }
    }
}

/// Structured result of one sandbox run. `value` is the parsed JSON result when `ok`.
#[derive(Debug, Clone, PartialEq)]
pub struct ScriptOutcome {
    pub ok: bool,
    pub value: Option<Value>,
    pub result_json: Option<String>,
    pub error: Option<String>,
    pub timeout: bool,
    pub logs: String,
}

/// How a script reaches its tools: a call goes out with its number and the answer comes back
/// with the same one, in any order.
pub struct ScriptHost {
    pub call: Box<dyn Fn(u64, String) + Send>,
    pub answers: Receiver<(u64, Result<Value, String>)>,
    pub limit: Arc<PausableLimit>,
    /// Set when nobody waits for the script any more.
    pub stop: Arc<AtomicBool>,
}

struct Execution {
    result_json: Option<String>,
    value: Option<Value>,
    error: Option<String>,
}

impl Execution {
    fn failure(error: String) -> Self {
        Execution {
            result_json: None,
            value: None,
            error: Some(error),
        }
    }
}

fn timeout_message(timeout: Duration) -> String {
    let secs = (timeout.as_millis() as u64).saturating_add(500) / 1000;
    format!(
        "codemode run exceeded its {secs} s limit. Use bash and process_manage for long-running work."
    )
}

fn out_of_memory_message(limit_bytes: usize) -> String {
    format!(
        "codemode ran out of memory (limit {} MiB)",
        limit_bytes / (1024 * 1024)
    )
}

fn classify_text(text: String, timed_out: &AtomicBool, limits: &RunLimits) -> String {
    if timed_out.load(Ordering::SeqCst) {
        return timeout_message(limits.timeout);
    }
    if text.to_ascii_lowercase().contains("out of memory") {
        return out_of_memory_message(limits.memory_limit_bytes);
    }
    text
}

fn describe_value<'js>(ctx: &Ctx<'js>, value: &JsValue<'js>) -> String {
    if let Some(text) = value.as_string() {
        return text.to_string().unwrap_or_default();
    }
    if let Some(object) = value.as_object()
        && let Some(exception) = Exception::from_object(object.clone())
    {
        let name = object
            .get::<_, Option<String>>("name")
            .ok()
            .flatten()
            .unwrap_or_else(|| "Error".to_owned());
        let message = exception.message().unwrap_or_default();
        let stack = exception.stack().unwrap_or_default();
        let base = if message.is_empty() {
            name
        } else {
            format!("{name}: {message}")
        };
        return if stack.is_empty() {
            base
        } else {
            format!("{base}\n{stack}")
        };
    }
    match ctx.json_stringify(value) {
        Ok(Some(text)) => text.to_string().unwrap_or_default(),
        Ok(None) => "undefined".to_owned(),
        Err(_) => {
            let _ = ctx.catch();
            value.type_name().to_owned()
        }
    }
}

fn describe_exception<'js>(ctx: &Ctx<'js>, error: JsError) -> String {
    if error.is_exception() {
        let value = ctx.catch();
        describe_value(ctx, &value)
    } else {
        error.to_string()
    }
}

fn failure_text<'js>(
    ctx: &Ctx<'js>,
    error: JsError,
    timed_out: &AtomicBool,
    limits: &RunLimits,
) -> String {
    if matches!(error, JsError::Allocation) {
        return out_of_memory_message(limits.memory_limit_bytes);
    }
    classify_text(describe_exception(ctx, error), timed_out, limits)
}

fn serialize_result<'js>(ctx: &Ctx<'js>, value: &JsValue<'js>) -> Result<String, String> {
    match ctx.json_stringify(value) {
        Ok(Some(text)) => text
            .to_string()
            .map_err(|error| format!("Tool result is not JSON-serializable: {error}")),
        Ok(None) => Ok("null".to_owned()),
        Err(error) => Err(format!(
            "Tool result is not JSON-serializable: {}",
            describe_exception(ctx, error)
        )),
    }
}

fn pump<'js>(
    ctx: &Ctx<'js>,
    promise: Promise<'js>,
    host: &ScriptHost,
    calls: &AtomicU64,
    timed_out: &AtomicBool,
    limits: &RunLimits,
) -> Execution {
    let mut budget = 100_000usize;
    let mut answered = 0;
    loop {
        if timed_out.load(Ordering::SeqCst) {
            return Execution::failure(timeout_message(limits.timeout));
        }
        match promise.state() {
            PromiseState::Resolved => {
                let value: JsValue = match promise.result::<JsValue>() {
                    Some(Ok(value)) => value,
                    Some(Err(error)) => {
                        return Execution::failure(failure_text(ctx, error, timed_out, limits));
                    }
                    None => continue,
                };
                return match serialize_result(ctx, &value) {
                    Ok(json) => Execution {
                        value: Some(serde_json::from_str(&json).unwrap_or(Value::Null)),
                        result_json: Some(json),
                        error: None,
                    },
                    Err(error) => Execution::failure(error),
                };
            }
            PromiseState::Rejected => {
                let _ = promise.result::<JsValue>();
                let rejected = ctx.catch();
                let text = describe_value(ctx, &rejected);
                return Execution::failure(classify_text(text, timed_out, limits));
            }
            PromiseState::Pending => {
                if !ctx.execute_pending_job() {
                    if timed_out.load(Ordering::SeqCst) {
                        return Execution::failure(timeout_message(limits.timeout));
                    }
                    if calls.load(Ordering::SeqCst) == answered {
                        return Execution::failure(
                            "codemode script is waiting on a promise that cannot resolve"
                                .to_owned(),
                        );
                    }
                    match host.answers.recv_timeout(HOST_POLL) {
                        Ok((id, answer)) => {
                            answered += 1;
                            let json = answer_json(answer, limits.max_result_bytes);
                            let deliver = ctx
                                .globals()
                                .get::<_, Function>("__hostResult")
                                .and_then(|deliver| deliver.call::<_, ()>((id, json)));
                            if let Err(error) = deliver {
                                return Execution::failure(failure_text(
                                    ctx, error, timed_out, limits,
                                ));
                            }
                        }
                        Err(RecvTimeoutError::Timeout) => {
                            if host.stop.load(Ordering::SeqCst) || host.limit.is_expired() {
                                timed_out.store(true, Ordering::SeqCst);
                            }
                        }
                        Err(RecvTimeoutError::Disconnected) => {
                            return Execution::failure(
                                "codemode host bridge closed before answering".to_owned(),
                            );
                        }
                    }
                    continue;
                }
                budget -= 1;
                if budget == 0 {
                    return Execution::failure(
                        "codemode exceeded its pending-job limit".to_owned(),
                    );
                }
            }
        }
    }
}

fn answer_json(answer: Result<Value, String>, max_result_bytes: usize) -> String {
    let json = match answer {
        Ok(value) => HostEnvelope::ok(value),
        Err(error) => HostEnvelope::error(error),
    }
    .into_json();
    if json.len() > max_result_bytes {
        return HostEnvelope::error(format!(
            "Tool result is too large ({} bytes > {max_result_bytes} bytes). Request less data or narrow the query.",
            json.len()
        ))
        .into_json();
    }
    json
}

#[allow(clippy::field_reassign_with_default)]
fn eval_options() -> EvalOptions {
    let mut options = EvalOptions::default();
    options.strict = false;
    options
}

/// Runs the agent's JavaScript async function body in a fresh runtime. Tool calls cross
/// a JSON-only bridge to `host`; the sandbox has no filesystem, network or host globals.
pub fn run_script(
    code: &str,
    manifest: &CodemodeManifest,
    limits: &RunLimits,
    host: ScriptHost,
) -> ScriptOutcome {
    let logs = Rc::new(RefCell::new(LogBuffer::new(limits.max_logs_chars)));
    let timed_out = Arc::new(AtomicBool::new(false));
    let execution =
        execute(code, manifest, limits, host, &logs, &timed_out).unwrap_or_else(|error| {
            Execution::failure(format!("codemode runtime could not start: {error}"))
        });
    let logs = logs.borrow().finish();
    let timeout = timed_out.load(Ordering::SeqCst);
    ScriptOutcome {
        ok: execution.error.is_none(),
        timeout: timeout && execution.error.is_some(),
        value: execution.value,
        result_json: execution.result_json,
        error: execution.error,
        logs,
    }
}

fn execute(
    code: &str,
    manifest: &CodemodeManifest,
    limits: &RunLimits,
    mut host: ScriptHost,
    logs: &Rc<RefCell<LogBuffer>>,
    timed_out: &Arc<AtomicBool>,
) -> rquickjs::Result<Execution> {
    let runtime = Runtime::new()?;
    runtime.set_memory_limit(limits.memory_limit_bytes);
    runtime.set_max_stack_size(limits.stack_limit_bytes);
    {
        let timed_out = Arc::clone(timed_out);
        let limit = Arc::clone(&host.limit);
        let stop = Arc::clone(&host.stop);
        runtime.set_interrupt_handler(Some(Box::new(move || {
            let expired = stop.load(Ordering::SeqCst) || limit.is_expired();
            if expired {
                timed_out.store(true, Ordering::SeqCst);
            }
            expired
        })));
    }
    let context = Context::full(&runtime)?;
    let calls = Arc::new(AtomicU64::new(0));
    let send = std::mem::replace(&mut host.call, Box::new(|_, _| {}));
    context.with(|ctx| {
        let started = Arc::clone(&calls);
        let host_fn = Function::new(ctx.clone(), move |id: u64, request: String| {
            started.fetch_add(1, Ordering::SeqCst);
            send(id, request);
        })?;
        let logs = Rc::clone(logs);
        let log_fn = Function::new(ctx.clone(), move |line: String| {
            logs.borrow_mut().push(&line);
        })?;
        ctx.globals().set("__hostCall", host_fn)?;
        ctx.globals().set("__hostLog", log_fn)?;
        let source = format!("(async function () {{\n{code}\n}})()");
        let promise = ctx
            .eval::<(), _>(bootstrap_source(manifest))
            .and_then(|()| ctx.eval_with_options::<Promise, _>(source, eval_options()));
        Ok(match promise {
            Ok(promise) => pump(&ctx, promise, &host, &calls, timed_out, limits),
            Err(error) => Execution::failure(failure_text(&ctx, error, timed_out, limits)),
        })
    })
}
