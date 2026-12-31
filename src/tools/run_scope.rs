//! Per-run scope carried through async context with tokio task-locals. The delivery target,
//! approver and session identity are per-run state while tools are built once at startup.
use std::collections::BTreeSet;
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use futures_util::future::BoxFuture;
use serde_json::Value;

use crate::gateway::call::channel::VoiceChannel;
use crate::llm::provider_main::ModelCapabilities;
use crate::usage::UsageOrigin;

use super::ask_user::AskRef;
use super::context::PreApprover;
use super::context::SavedToolCall;
use super::gate::ToolBlocked;
use super::policy::ApprovalAnswer;
use super::send_message::{ReactRef, SendRef};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ViewFormat {
    Html,
    Svg,
}

impl ViewFormat {
    pub fn as_str(self) -> &'static str {
        match self {
            ViewFormat::Html => "html",
            ViewFormat::Svg => "svg",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ViewPayload {
    pub title: String,
    pub code: String,
    pub format: ViewFormat,
}

pub trait Viewer: Send + Sync {
    fn show<'a>(&'a self, view: &'a ViewPayload) -> BoxFuture<'a, Result<(), String>>;
}

#[derive(Clone, Default)]
pub struct ViewRef {
    viewer: Option<Arc<dyn Viewer>>,
}

impl ViewRef {
    pub fn new(viewer: Arc<dyn Viewer>) -> Self {
        ViewRef {
            viewer: Some(viewer),
        }
    }

    pub fn none() -> Self {
        ViewRef::default()
    }

    pub fn is_available(&self) -> bool {
        self.viewer.is_some()
    }

    pub async fn show(&self, view: &ViewPayload) -> Option<Result<(), String>> {
        match &self.viewer {
            Some(viewer) => Some(viewer.show(view).await),
            None => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ResumedApproval {
    pub tool: String,
    pub args: Value,
    pub context: String,
    pub answer: ApprovalAnswer,
    pub used: bool,
}

#[derive(Clone, Default)]
pub struct RunScope {
    pub send_ref: Option<SendRef>,
    /// A routine/subagent scope omits it.
    pub ask_ref: Option<AskRef>,
    pub react_ref: Option<ReactRef>,
    pub view_ref: Option<ViewRef>,
    pub approver: Option<Arc<dyn PreApprover>>,
    pub tool_call: Option<SavedToolCall>,
    pub resumed_approval: Option<Arc<Mutex<ResumedApproval>>>,
    pub session_id: Option<String>,
    /// Chat session this run works for (the bound session of a routine, or the turn's own).
    pub chat_session_id: Option<String>,
    pub model_profile: Option<String>,
    pub capabilities: Option<ModelCapabilities>,
    pub routine_name: Option<String>,
    /// Set to true when the run is cancelled.
    pub signal: Option<Arc<AtomicBool>>,
    /// Cancellation of the turn that owns this scope, when there is one.
    pub cancel: Option<crate::util::cancel::TurnCancellation>,
    /// Pauses or resumes a durable checkpoint while waiting on a person.
    pub checkpoint_disarm: Option<Arc<dyn Fn() + Send + Sync>>,
    pub checkpoint_arm: Option<Arc<dyn Fn() + Send + Sync>>,
    /// True for a worker subagent scope.
    pub worker: bool,
    /// True when the run cannot reach the human: approvals are denied.
    pub non_interactive: bool,
    /// The voice of the person, once a call joins this run.
    pub voice: Option<Arc<VoiceChannel>>,
    /// Told when the run starts and stops waiting for a call to be answered.
    pub call_waiting: Option<Arc<dyn Fn(bool) + Send + Sync>>,
    pub provider_session_key: Option<String>,
    pub usage_origin: Option<UsageOrigin>,
    /// One-shot markers: a hint is delivered once per run.
    pub once: Arc<Mutex<BTreeSet<String>>>,
}

impl RunScope {
    pub fn with_send(send_ref: SendRef) -> Self {
        RunScope {
            send_ref: Some(send_ref),
            ..RunScope::default()
        }
    }

    pub fn mark_once(&self, key: &str) -> bool {
        self.once
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(key.to_owned())
    }

    pub fn aborted(&self) -> bool {
        self.signal
            .as_ref()
            .is_some_and(|signal| signal.load(Ordering::SeqCst))
            || self
                .cancel
                .as_ref()
                .is_some_and(crate::util::cancel::TurnCancellation::is_cancelled)
    }
}

type Cleanup = Box<dyn FnOnce() + Send>;
type Cleanups = Arc<Mutex<Vec<Cleanup>>>;

struct RunState {
    owner: u64,
    cleanups: Cleanups,
}

tokio::task_local! {
    static SCOPE: RunScope;
    static RUN_STATE: RunState;
}

struct CleanupGuard(Cleanups);

impl Drop for CleanupGuard {
    fn drop(&mut self) {
        let cleanups = {
            let mut guard = self
                .0
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            std::mem::take(&mut *guard)
        };
        for cleanup in cleanups {
            cleanup();
        }
    }
}

fn next_owner() -> u64 {
    use std::sync::atomic::AtomicU64;
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

/// Runs `fut` inside an explicit run scope; cleanups registered with `on_run_end` run at exit.
pub async fn with_run_scope<F, T>(scope: RunScope, fut: F) -> T
where
    F: Future<Output = T>,
{
    let cleanups = Arc::new(Mutex::new(Vec::new()));
    let state = RunState {
        owner: next_owner(),
        cleanups: cleanups.clone(),
    };
    let guard = CleanupGuard(cleanups);
    let result = SCOPE.scope(scope, RUN_STATE.scope(state, fut)).await;
    drop(guard);
    result
}

/// Runs one tool call with its own scope inside the run it belongs to.
pub async fn with_call_scope<F: Future>(scope: RunScope, fut: F) -> F::Output {
    if RUN_STATE.try_with(|_| ()).is_ok() {
        SCOPE.scope(scope, fut).await
    } else {
        with_run_scope(scope, fut).await
    }
}

pub fn current_run_owner() -> Option<u64> {
    RUN_STATE.try_with(|state| state.owner).ok()
}

pub fn on_run_end(cleanup: impl FnOnce() + Send + 'static) {
    if let Ok(state) = RUN_STATE.try_with(|state| state.cleanups.clone()) {
        state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(Box::new(cleanup));
    }
}

pub fn current_run_scope() -> Option<RunScope> {
    SCOPE.try_with(Clone::clone).ok()
}

#[derive(Default)]
pub struct WorkerScopeOptions {
    pub run_id: Option<String>,
    pub profile: Option<String>,
    pub chat_session_id: Option<String>,
    pub approver: Option<Arc<dyn PreApprover>>,
    pub signal: Option<Arc<AtomicBool>>,
    pub capabilities: Option<ModelCapabilities>,
}

/// Worker subagent scope: own run identity and fresh delivery state, sharing chat identity.
pub async fn with_worker_scope<F, T>(fut: F, opts: WorkerScopeOptions) -> T
where
    F: Future<Output = T>,
{
    let current = current_run_scope();
    let capabilities = opts
        .capabilities
        .or_else(|| current.as_ref().and_then(|scope| scope.capabilities));
    let chat_session_id = match opts.chat_session_id {
        Some(value) if !value.trim().is_empty() => Some(value.trim().to_owned()),
        Some(_) => None,
        None => current
            .as_ref()
            .and_then(|scope| scope.chat_session_id.clone()),
    };
    let model_profile = match opts.profile {
        Some(value) if !value.is_empty() => Some(value),
        Some(_) => None,
        None => current
            .as_ref()
            .and_then(|scope| scope.model_profile.clone()),
    };
    let scope = RunScope {
        send_ref: Some(SendRef::default()),
        session_id: opts
            .run_id
            .or_else(|| current.as_ref().and_then(|scope| scope.session_id.clone())),
        chat_session_id,
        model_profile,
        capabilities,
        approver: opts.approver,
        signal: opts.signal,
        worker: true,
        ..RunScope::default()
    };
    with_run_scope(scope, fut).await
}

/// No approver and no question target: an operation that would ask is denied.
pub async fn with_non_interactive_scope<F, T>(
    fut: F,
    run_id: Option<String>,
    profile: Option<String>,
    capabilities: Option<ModelCapabilities>,
) -> T
where
    F: Future<Output = T>,
{
    let current = current_run_scope();
    let effective = capabilities.or_else(|| current.as_ref().and_then(|scope| scope.capabilities));
    let scope = RunScope {
        send_ref: Some(SendRef::default()),
        session_id: run_id.or_else(|| current.as_ref().and_then(|scope| scope.session_id.clone())),
        chat_session_id: current
            .as_ref()
            .and_then(|scope| scope.chat_session_id.clone()),
        model_profile: match profile {
            Some(value) if !value.is_empty() => Some(value),
            Some(_) => None,
            None => current
                .as_ref()
                .and_then(|scope| scope.model_profile.clone()),
        },
        capabilities: effective,
        non_interactive: true,
        ..RunScope::default()
    };
    with_run_scope(scope, fut).await
}

/// Runs a model call attributed to a fixed origin without changing the rest of the scope.
pub async fn with_usage_origin<F, T>(origin: UsageOrigin, fut: F) -> T
where
    F: Future<Output = T>,
{
    let mut scope = current_run_scope().unwrap_or_else(|| RunScope {
        send_ref: Some(SendRef::default()),
        ..RunScope::default()
    });
    scope.usage_origin = Some(origin);
    with_run_scope(scope, fut).await
}

/// Runs a side call under a fixed relay cache identity without changing the rest of the scope.
pub async fn with_provider_session_key<F, T>(key: Option<&str>, fut: F) -> T
where
    F: Future<Output = T>,
{
    let Some(value) = key.map(str::trim).filter(|value| !value.is_empty()) else {
        return fut.await;
    };
    let mut scope = current_run_scope().unwrap_or_else(|| RunScope {
        send_ref: Some(SendRef::default()),
        ..RunScope::default()
    });
    scope.provider_session_key = Some(value.to_owned());
    with_run_scope(scope, fut).await
}

/// Re-enters a captured scope from an async boundary that lost it.
pub fn snapshot_run_scope() -> Option<RunScope> {
    current_run_scope()
}

pub fn turn_closed(send_ref: Option<&SendRef>) -> bool {
    send_ref.is_some_and(|target| target.used() || target.silent())
}

const STATUS_ACTIONS: [(&str, &[&str]); 5] = [
    ("delegate_task", &["tail", "list"]),
    ("process_manage", &["list", "poll", "log"]),
    ("routine", &["list", "get_state", "log"]),
    ("todo", &["list", "get", "notify"]),
    ("sessions", &["list"]),
];

pub fn assert_turn_open(name: &str, input: &Value) -> Result<(), ToolBlocked> {
    if !turn_closed(
        current_run_scope()
            .and_then(|scope| scope.send_ref)
            .as_ref(),
    ) {
        return Ok(());
    }
    let action = input
        .get("action")
        .and_then(Value::as_str)
        .or_else(|| matches!(name, "routine" | "todo" | "sessions").then_some("list"));
    if let Some(action) = action
        && STATUS_ACTIONS
            .iter()
            .any(|(tool, actions)| *tool == name && actions.contains(&action))
    {
        return Ok(());
    }
    Err(ToolBlocked::policy_blocked(
        name,
        "The turn is already closed",
    ))
}
