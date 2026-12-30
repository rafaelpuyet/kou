//! What a run may not do: overlap itself, or act again when only its log is missing.
use std::collections::BTreeSet;
use std::sync::{Arc, Mutex, PoisonError};

use futures_util::future::BoxFuture;
use serde_json::Value;

use crate::routine::{RoutineExecuteOptions, RoutineJob};
use crate::tools::registry::{Tool, ToolError, ToolOutput, ToolRegistry};

struct DisabledTool {
    inner: Arc<dyn Tool>,
}

impl Tool for DisabledTool {
    fn name(&self) -> &str {
        self.inner.name()
    }

    fn description(&self) -> String {
        self.inner.description()
    }

    fn parameters(&self) -> Value {
        self.inner.parameters()
    }

    /// It never acts, so nobody has to allow it.
    fn gates_itself(&self) -> bool {
        true
    }

    fn run<'a>(&'a self, _args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async {
            Ok(ToolOutput::text(
                serde_json::json!({"error": "Only `routine log` is available now."}).to_string(),
            ))
        })
    }
}

/// Every tool stays declared so the cached prefix still matches; only the log can act.
pub(super) fn only_routine_log(registry: &ToolRegistry) -> Result<ToolRegistry, String> {
    let mut only = ToolRegistry::new();
    for name in registry.names() {
        let Some(tool) = registry.get(&name) else {
            continue;
        };
        let tool: Arc<dyn Tool> = if name == "routine" {
            tool
        } else {
            Arc::new(DisabledTool { inner: tool })
        };
        only.register(tool).map_err(|error| error.to_string())?;
    }
    only.inherit_hidden(registry);
    Ok(only)
}

pub(super) type RunningRuns = Mutex<BTreeSet<String>>;

/// One run at a time of each routine, or of each notification case.
pub(super) struct RunningRun<'a> {
    runs: &'a RunningRuns,
    key: String,
}

impl<'a> RunningRun<'a> {
    pub(super) fn start(
        runs: &'a RunningRuns,
        job: &RoutineJob,
        opts: &RoutineExecuteOptions,
    ) -> Result<Self, String> {
        let key = match &opts.notification {
            Some(marker) => format!("{}\0{}", job.name, marker.id),
            None => job.name.clone(),
        };
        let mut running = runs.lock().unwrap_or_else(PoisonError::into_inner);
        if !running.insert(key.clone()) {
            return Err(format!("routine job \"{}\" is already running", job.name));
        }
        Ok(RunningRun { runs, key })
    }
}

impl Drop for RunningRun<'_> {
    fn drop(&mut self) {
        let mut running = self.runs.lock().unwrap_or_else(PoisonError::into_inner);
        running.remove(&self.key);
    }
}
