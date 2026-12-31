use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};

use futures_util::future::BoxFuture;
use serde_json::Value;

use crate::manual::commands::dispatch;
use crate::manual::input::req_string;
use crate::manual::schemas::{
    tool_description, tool_parameters, verb_description, verb_parameters,
};
use crate::memory::Embedder;
use crate::tools::{Tool, ToolError, ToolOutput, ToolRegistry};

static FS_LOCK: Mutex<()> = Mutex::new(());

pub(crate) fn lock_fs() -> MutexGuard<'static, ()> {
    FS_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[derive(Clone)]
pub struct ManualContext {
    pub data_dir: PathBuf,
    pub embedder: Option<Arc<dyn Embedder>>,
}

impl ManualContext {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        ManualContext {
            data_dir: data_dir.into(),
            embedder: None,
        }
    }

    pub fn with_embedder(mut self, embedder: Arc<dyn Embedder>) -> Self {
        self.embedder = Some(embedder);
        self
    }
}

pub struct ManualVerbTool {
    ctx: ManualContext,
    verb: &'static str,
}

impl Tool for ManualVerbTool {
    fn name(&self) -> &str {
        self.verb
    }

    fn description(&self) -> String {
        verb_description(self.verb)
    }

    fn parameters(&self) -> Value {
        verb_parameters(self.verb)
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let output = dispatch(&self.ctx, self.verb, &args)?;
            Ok(ToolOutput::text(output.to_string()))
        })
    }
}

pub struct ManualTool {
    ctx: ManualContext,
}

impl Tool for ManualTool {
    fn name(&self) -> &str {
        "manual"
    }

    fn description(&self) -> String {
        tool_description()
    }

    fn parameters(&self) -> Value {
        tool_parameters()
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let action = req_string(&args, "action")?;
            let verb = match action.as_str() {
                "search" => "manual_search",
                "list" => "manual_list",
                "read" => "manual_read",
                "write" => "manual_write",
                "move" => "manual_move",
                "delete" => "manual_delete",
                other => {
                    return Err(ToolError::Failed(format!("unknown action: {other}")));
                }
            };
            let output = dispatch(&self.ctx, verb, &args)?;
            Ok(ToolOutput::text(output.to_string()))
        })
    }
}

pub fn create_manual_tool(ctx: &ManualContext) -> Arc<dyn Tool> {
    Arc::new(ManualTool { ctx: ctx.clone() })
}

pub fn create_manual_tools(ctx: &ManualContext) -> Vec<Arc<dyn Tool>> {
    let verbs = [
        "manual_list",
        "manual_search",
        "manual_read",
        "manual_write",
        "manual_move",
        "manual_delete",
    ];
    verbs
        .iter()
        .map(|verb| {
            Arc::new(ManualVerbTool {
                ctx: ctx.clone(),
                verb,
            }) as Arc<dyn Tool>
        })
        .collect()
}

pub fn register_manual_tools(
    registry: &mut ToolRegistry,
    ctx: &ManualContext,
) -> Result<(), ToolError> {
    registry.register(create_manual_tool(ctx))?;
    for tool in create_manual_tools(ctx) {
        registry.register(tool)?;
    }
    Ok(())
}
