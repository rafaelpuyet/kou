//! The tool registry and the gate every call passes through: policy first, approval when the
//! person asked for it, and a result the model can read.
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use futures_util::future::BoxFuture;
use serde_json::Value;

use super::context::{Asked, GateContext, authorize_asking, settle_text};
use super::gate::ToolBlocked;
use super::policy::{Policy, PolicyVerdict};
use crate::llm::ToolDefinition;
use crate::llm::loop_bounds::PausableLimit;

pub use super::context::{PreApprovalRequest as ApprovalRequest, PreApprover as Approver};

/// What one tool returns to the model.
#[derive(Debug, Clone, PartialEq)]
pub struct ToolOutput {
    pub content: String,
    /// The person sees a short line while the tool works; it is not the result.
    pub progress: Option<String>,
}

impl ToolOutput {
    pub fn text(content: impl Into<String>) -> Self {
        ToolOutput {
            content: content.into(),
            progress: None,
        }
    }

    pub fn with_progress(mut self, progress: impl Into<String>) -> Self {
        self.progress = Some(progress.into());
        self
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ToolError {
    #[error("{0}")]
    Failed(String),
    #[error("{0}")]
    Denied(String),
}

/// A tool the model can call.
pub trait Tool: Send + Sync {
    fn name(&self) -> &str;
    fn description(&self) -> String;
    /// The JSON Schema of the arguments, sent to the provider.
    fn parameters(&self) -> Value;
    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>>;

    fn definition(&self) -> ToolDefinition {
        ToolDefinition::function(self.name(), Some(self.description()), self.parameters())
    }

    /// The arguments as the policy and the person see them; a tool can expand defaults here.
    fn approval_args(&self, args: &Value, _data_dir: Option<&Path>) -> Value {
        args.clone()
    }

    /// True for a tool that asks by itself, showing the person more than its arguments.
    fn gates_itself(&self) -> bool {
        false
    }
}

/// The order tools are offered to the model, matching the TypeScript server.
const MODEL_TOOL_ORDER: &[&str] = &[
    "read",
    "write",
    "edit",
    "bash",
    "computer",
    "clarify",
    "widget",
    "search_files",
    "search_history",
    "memory",
    "manual",
    "routine",
    "todo",
    "sessions",
    "record",
    "transcribe",
    "process_manage",
    "browser",
    "vault",
    "call",
    "send_message",
    "calendar",
    "gmail",
    "speak",
    "skill",
    "codemode",
    "delegate_task",
];

fn model_order(name: &str) -> usize {
    MODEL_TOOL_ORDER
        .iter()
        .position(|item| *item == name)
        .unwrap_or(usize::MAX)
}

#[derive(Default)]
pub struct ToolRegistry {
    tools: BTreeMap<String, Arc<dyn Tool>>,
    order: Vec<String>,
    hidden: BTreeSet<String>,
    data_dir: Option<PathBuf>,
}

impl std::fmt::Debug for ToolRegistry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ToolRegistry")
            .field("tools", &self.tools.keys().collect::<Vec<_>>())
            .finish()
    }
}

impl ToolRegistry {
    pub fn new() -> Self {
        ToolRegistry::default()
    }

    pub fn set_data_dir(&mut self, data_dir: impl Into<PathBuf>) {
        self.data_dir = Some(data_dir.into());
    }

    pub fn register(&mut self, tool: Arc<dyn Tool>) -> Result<(), ToolError> {
        let name = tool.name().to_owned();
        if self.tools.contains_key(&name) {
            return Err(ToolError::Failed(format!("duplicate tool: {name}")));
        }
        self.order.push(name.clone());
        self.tools.insert(name, tool);
        Ok(())
    }

    /// Replaces a registered tool keeping its place, or registers it when absent.
    pub fn replace(&mut self, tool: Arc<dyn Tool>) -> Result<(), ToolError> {
        let name = tool.name().to_owned();
        if !self.tools.contains_key(&name) {
            self.order.push(name.clone());
        }
        self.tools.insert(name, tool);
        Ok(())
    }

    /// Keeps a tool callable by name without offering it to the model.
    pub fn hide(&mut self, name: &str) {
        if self.tools.contains_key(name) {
            self.hidden.insert(name.to_owned());
        }
    }

    pub fn hide_prefix(&mut self, prefix: &str) {
        let names: Vec<String> = self
            .tools
            .keys()
            .filter(|name| name.starts_with(prefix))
            .cloned()
            .collect();
        for name in names {
            self.hidden.insert(name);
        }
    }

    /// Copies hidden tool names another registry marks as internal.
    pub fn inherit_hidden(&mut self, other: &ToolRegistry) {
        for name in &other.hidden {
            self.hide(name);
        }
    }

    pub fn unregister(&mut self, name: &str) -> bool {
        self.order.retain(|item| item != name);
        self.hidden.remove(name);
        self.tools.remove(name).is_some()
    }

    /// Removes all tools whose name starts with the prefix.
    pub fn unregister_prefix(&mut self, prefix: &str) -> usize {
        let names: Vec<String> = self
            .tools
            .keys()
            .filter(|name| name.starts_with(prefix))
            .cloned()
            .collect();
        for name in &names {
            self.order.retain(|item| item != name);
            self.hidden.remove(name);
            self.tools.remove(name);
        }
        names.len()
    }

    pub fn register_all(
        &mut self,
        tools: impl IntoIterator<Item = Arc<dyn Tool>>,
    ) -> Result<(), ToolError> {
        for tool in tools {
            self.register(tool)?;
        }
        Ok(())
    }

    pub fn list(&self) -> Vec<String> {
        self.names()
    }

    pub fn get(&self, name: &str) -> Option<Arc<dyn Tool>> {
        self.tools.get(name).cloned()
    }

    pub fn names(&self) -> Vec<String> {
        self.order.clone()
    }

    /// Registered tools visible to the model, in registration order.
    pub fn model_names(&self) -> Vec<String> {
        self.order
            .iter()
            .filter(|name| !self.hidden.contains(*name))
            .cloned()
            .collect()
    }

    /// Orders the registered tools as the upstream main registry offers them.
    pub fn sort_for_model(&mut self) {
        self.order.sort_by_key(|name| model_order(name));
    }

    pub fn definitions(&self, only: Option<&[String]>) -> Vec<ToolDefinition> {
        let wanted = only
            .map(<[String]>::to_vec)
            .unwrap_or_else(|| self.model_names());
        wanted
            .iter()
            .filter(|name| only.is_some() || !self.hidden.contains(*name))
            .filter_map(|name| self.tools.get(name))
            .map(|tool| tool.definition())
            .collect()
    }

    /// Runs one call through the policy and, when needed, the person.
    pub async fn run(
        &self,
        policy: &Policy,
        approver: Option<&dyn Approver>,
        name: &str,
        args: Value,
    ) -> Result<ToolOutput, ToolError> {
        let Some(tool) = self.get(name) else {
            return Err(ToolError::Failed(format!("unknown tool: {name}")));
        };
        let data_dir = self.data_dir.clone().unwrap_or_default();
        if !tool.gates_itself() {
            let approved_args = tool.approval_args(&args, self.data_dir.as_deref());
            let ctx = GateContext::new(&data_dir, policy.clone());
            let asked = Asked {
                approver,
                ..Asked::default()
            };
            // Boxed, like the call below: tools start turns that run more tools on one stack.
            Box::pin(authorize_asking(name, &ctx, &approved_args, asked))
                .await
                .map_err(ToolBlocked::into_tool_error)?;
        }
        let output = tool.run(args).await?;
        Ok(ToolOutput {
            content: settle_text(name, &data_dir, output.content),
            ..output
        })
    }
}

impl ToolRegistry {
    /// The same under the per-operation limit; a phone call lasts as long as the person wants.
    pub async fn run_within(
        &self,
        timeout_ms: u64,
        policy: &Policy,
        approver: Option<&dyn Approver>,
        name: &str,
        args: Value,
    ) -> Result<ToolOutput, ToolError> {
        let run = Box::pin(self.run(policy, approver, name, args));
        if name == "call" {
            return run.await;
        }
        PausableLimit::new(Duration::from_millis(timeout_ms))
            .bound(run)
            .await
            .unwrap_or_else(|| {
                Err(ToolError::Failed(format!(
                    "tool {name} exceeded the {timeout_ms} ms per-operation limit"
                )))
            })
    }
}

/// The verdict for a call, for handlers that gate a single action before running it.
pub fn gate(policy: &Policy, tool: &str, args: Option<&Value>) -> PolicyVerdict {
    policy.check(tool, args)
}
