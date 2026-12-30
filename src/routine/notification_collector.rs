//! Notification collector poll loop and ready-case dispatch.
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use futures_util::future::BoxFuture;
use serde_json::{Value, json};

use super::model::RoutineJob;
use super::notification_batch::{NotificationCase, parse_notification_batch};
use super::notification_inbox::{
    NotificationInboxJob, get_notification_cursor, ingest_notification_batch,
    list_notification_cases, mark_notification_dispatched, release_notification_dispatch,
};
use super::script_runner::{RoutineScriptResult, script_failure_text};
use crate::tools::context::{ExecOptions, ExecResult, node_program, run_exec_file};
use crate::tools::policy::{PermissionMode, Policy};
use crate::tools::run_scope::{RunScope, with_run_scope};
use crate::tools::send_message::SendRef;

const DISPATCH_BATCH_SIZE: usize = 3;
const COLLECTOR_TIMEOUT_MS: u64 = 30_000;

pub type CollectorDispatchFn = Arc<
    dyn Fn(RoutineJob, NotificationCase) -> BoxFuture<'static, Result<bool, String>> + Send + Sync,
>;
pub type CodemodeRunnerFn =
    Arc<dyn Fn(String) -> BoxFuture<'static, Result<Value, String>> + Send + Sync>;
pub type CollectorActiveFn = Arc<dyn Fn(&RoutineJob) -> bool + Send + Sync>;

#[derive(Clone)]
pub struct CollectorDeps {
    pub data_dir: PathBuf,
    pub workdir_root: Option<PathBuf>,
    pub policy: Option<Policy>,
    pub dispatch: Option<CollectorDispatchFn>,
    pub run_codemode: Option<CodemodeRunnerFn>,
    pub is_active: CollectorActiveFn,
}

impl CollectorDeps {
    pub fn new(data_dir: impl Into<PathBuf>, is_active: CollectorActiveFn) -> Self {
        CollectorDeps {
            data_dir: data_dir.into(),
            workdir_root: None,
            policy: None,
            dispatch: None,
            run_codemode: None,
            is_active,
        }
    }
}

fn check_policy(policy: Option<&Policy>, tool: &str, args: &Value) -> Result<(), String> {
    let Some(policy) = policy else {
        return Err("routine script has no permission policy".into());
    };
    let verdict = policy.check(tool, Some(args));
    if verdict.mode != PermissionMode::Auto {
        return Err(format!("{tool} denied: {}", verdict.reason));
    }
    Ok(())
}

fn assert_within_readable(cwd: &Path, path: &Path) -> Result<PathBuf, String> {
    let root = crate::memory::path_util::resolve_real(cwd).map_err(|error| error.to_string())?;
    let real = crate::memory::path_util::resolve_real(path).map_err(|error| error.to_string())?;
    if !crate::memory::path_util::contains_path(&root, &real) {
        return Err(format!(
            "path is outside the readable roots ({})",
            real.to_string_lossy()
        ));
    }
    Ok(real)
}

/// The script gets a clean environment and is killed with everything it started.
async fn run_node_collector(
    cwd: PathBuf,
    file: &Path,
    cursor: String,
) -> Result<ExecResult, String> {
    let (node, extra_env) = node_program();
    let options = ExecOptions {
        timeout_ms: COLLECTOR_TIMEOUT_MS,
        max_buffer: Some(2 * 1024 * 1024),
        extra_env: extra_env
            .into_iter()
            .chain([("KOU_NOTIFICATION_CURSOR".to_owned(), cursor)])
            .collect(),
        ..ExecOptions::new(cwd)
    };
    run_exec_file(&node, &[file.to_string_lossy().into_owned()], &options)
        .await
        .map_err(|error| error.to_string())
}

async fn poll(deps: &CollectorDeps, job: &RoutineJob) -> Result<(), String> {
    let cwd = deps
        .workdir_root
        .clone()
        .unwrap_or_else(|| deps.data_dir.clone());
    let cwd = crate::memory::path_util::absolute(&cwd);
    let notifications = job
        .notifications
        .as_ref()
        .ok_or_else(|| "This routine has no notification source".to_owned())?;
    let relative_path = notifications.script_path.clone();
    let inbox = NotificationInboxJob::from_job(job);
    let cursor = get_notification_cursor(&deps.data_dir, &inbox).map_err(|e| e.to_string())?;
    let job_for_ingest = job.clone();
    if notifications.runtime.as_deref() == Some("codemode") {
        let run_codemode = deps
            .run_codemode
            .as_ref()
            .ok_or_else(|| "The codemode collector runtime is not available.".to_owned())?;
        let joined = cwd.join(&relative_path);
        let file = assert_within_readable(&cwd, &joined)?;
        let source = std::fs::read_to_string(&file).map_err(|error| error.to_string())?;
        let cursor_json =
            serde_json::to_string(cursor.as_deref().unwrap_or("")).map_err(|e| e.to_string())?;
        let code = format!("const cursor = {cursor_json};\n{source}");
        let policy_args = json!({ "action": "run" });
        check_policy(deps.policy.as_ref(), "codemode", &policy_args)?;
        let scope = RunScope {
            send_ref: Some(SendRef::default()),
            session_id: Some(format!("collector:{}", job.name)),
            chat_session_id: job.session_id.clone().filter(|value| !value.is_empty()),
            ..RunScope::default()
        };
        let result = with_run_scope(scope, run_codemode(code)).await?;
        if (deps.is_active)(&job_for_ingest) {
            let serialized = serde_json::to_string(&result).map_err(|error| error.to_string())?;
            let batch = parse_notification_batch(&serialized).map_err(|error| error.to_string())?;
            ingest_notification_batch(&deps.data_dir, &inbox, &batch)
                .map_err(|error| error.to_string())?;
        }
        return Ok(());
    }
    let command = format!("node \"./{relative_path}\"");
    let policy_args = json!({ "command": command, "cwd": cwd.to_string_lossy() });
    check_policy(deps.policy.as_ref(), "bash", &policy_args)?;
    let joined = cwd.join(&relative_path);
    let file = assert_within_readable(&cwd, &joined)?;
    let output = run_node_collector(cwd, &file, cursor.unwrap_or_default())
        .await
        .map_err(|error| format!("The notification collector did not complete: {error}"))?;
    if output.exit_code != 0 {
        let text = script_failure_text(&RoutineScriptResult {
            stdout: output.stdout,
            stderr: output.stderr,
            exit_code: output.exit_code,
        });
        return Err(format!("The notification collector failed. {text}"));
    }
    if (deps.is_active)(&job_for_ingest) {
        let batch = parse_notification_batch(&output.stdout).map_err(|error| error.to_string())?;
        ingest_notification_batch(&deps.data_dir, &inbox, &batch)
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[derive(Clone)]
pub struct NotificationCollector {
    deps: Arc<CollectorDeps>,
    in_flight: Arc<Mutex<std::collections::BTreeSet<String>>>,
}

impl NotificationCollector {
    pub fn new(deps: CollectorDeps) -> Self {
        NotificationCollector {
            deps: Arc::new(deps),
            in_flight: Arc::new(Mutex::new(std::collections::BTreeSet::new())),
        }
    }

    async fn dispatch_ready(&self, job: &RoutineJob) -> Result<(), String> {
        let Some(wake) = self.deps.dispatch.as_ref().cloned() else {
            return Ok(());
        };
        if !(self.deps.is_active)(job) {
            return Ok(());
        }
        let inbox = NotificationInboxJob::from_job(job);
        let items = list_notification_cases(&self.deps.data_dir, &inbox, DISPATCH_BATCH_SIZE, 0)
            .map_err(|error| error.to_string())?;
        for item in items {
            if !(self.deps.is_active)(job) {
                continue;
            }
            let already = {
                let mut guard = self
                    .in_flight
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                !guard.insert(item.id.clone())
            };
            if already {
                continue;
            }
            let outcome: Result<(), String> = async {
                let marked = mark_notification_dispatched(
                    &self.deps.data_dir,
                    &inbox,
                    &item.id,
                    item.revision,
                )
                .map_err(|error| error.to_string())?;
                if !marked {
                    return Ok(());
                }
                let admitted = wake(job.clone(), item.clone()).await?;
                if !admitted {
                    release_notification_dispatch(
                        &self.deps.data_dir,
                        &inbox,
                        &item.id,
                        item.revision,
                        None,
                    )
                    .map_err(|error| error.to_string())?;
                }
                Ok(())
            }
            .await;
            if outcome.is_err() {
                let _ = release_notification_dispatch(
                    &self.deps.data_dir,
                    &inbox,
                    &item.id,
                    item.revision,
                    None,
                );
                crate::log_warn!("[routine:{}] notification turn left pending", job.name);
            }
            self.in_flight
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .remove(&item.id);
        }
        Ok(())
    }

    pub fn collect(&self, job: RoutineJob) -> BoxFuture<'static, Result<(), String>> {
        let collector = self.clone();
        Box::pin(async move {
            collector.dispatch_ready(&job).await?;
            let poll_result = poll(&collector.deps, &job).await;
            // Ingested cases must be dispatched even when the source failed this poll.
            let dispatch_result = collector.dispatch_ready(&job).await;
            match dispatch_result {
                Err(error) => Err(error),
                Ok(()) => poll_result,
            }
        })
    }
}

pub fn create_notification_collector(deps: CollectorDeps) -> NotificationCollector {
    NotificationCollector::new(deps)
}
