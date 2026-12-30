//! Composed tool registry: adds the process registry, browser, computer, routine, UI,
//! sessions, voice and MCP tools on top of the core registry builder.
use std::path::PathBuf;
use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::{Value, json};
use tokio::sync::RwLock;

use crate::app::app_memory::{effective_embeddings, effective_reranker};
use crate::app::classifiers::vault_model_classifier;
use crate::app::models::ModelsSubsystem;
use crate::app::tools::{BuiltRegistry, RegistryDeps, build_registry_custom};
use crate::app::{RuntimeError, RuntimeSettings};
use crate::llm::messages::{ChatMessage, ModelRequest};
use crate::llm::stream::{Transport, stream_chat};
use crate::mcp::{McpDispatchTool, McpManager, McpToolDescriptor};
use crate::memory::MemoryConfigSource;
use crate::routine::routine_tool;
use crate::routine::tool_schema::RoutineJobToolDeps;
use crate::tools::base_compose::compose_session_tools;
use crate::tools::base_ui::{ClarifyTool, WidgetDesigner, WidgetTool};
use crate::tools::browser::{AnswerModel, BrowserHandoffHub, BrowserSession, BrowserTool};
use crate::tools::computer::{ComputerController, ComputerTool};
use crate::tools::memory::MemoryTool;
use crate::tools::process::{ProcessManageTool, ProcessRegistry, SpawnOptions};
use crate::tools::registry::{Tool, ToolError, ToolOutput};
use crate::tools::{
    CallTool, GateContext, Policy, PreApprover, SessionsTool, StartCall, VaultTool,
};
use crate::voice::speak_tool::{SettingsSource, SpeakTool, SpeakToolDeps};
use crate::voice::transcribe_tool::{TranscribeToolDeps, create_transcribe_tool};

/// Handle for one tool call: the shell wrapper that forwards background commands to the shared
/// process registry, delegating everything else to the base shell tool.
pub struct ProcessBashTool {
    inner: Arc<dyn Tool>,
    workspace: PathBuf,
    processes: Arc<ProcessRegistry>,
}

impl ProcessBashTool {
    pub fn new(inner: Arc<dyn Tool>, workspace: PathBuf, processes: Arc<ProcessRegistry>) -> Self {
        ProcessBashTool {
            inner,
            workspace,
            processes,
        }
    }
}

fn resolve_cwd(workspace: &std::path::Path, raw: &str) -> Result<PathBuf, String> {
    let path = std::path::Path::new(raw);
    let cwd = if path.is_absolute() {
        path.to_path_buf()
    } else {
        workspace.join(path)
    };
    if cwd.is_dir() {
        Ok(cwd)
    } else {
        Err(format!("bash cwd is not a directory: {raw}"))
    }
}

impl Tool for ProcessBashTool {
    fn name(&self) -> &str {
        self.inner.name()
    }

    fn description(&self) -> String {
        self.inner.description()
    }

    fn parameters(&self) -> Value {
        self.inner.parameters()
    }

    fn approval_args(&self, args: &Value, data_dir: Option<&std::path::Path>) -> Value {
        self.inner.approval_args(args, data_dir)
    }

    fn gates_itself(&self) -> bool {
        self.inner.gates_itself()
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            if args.get("background").and_then(Value::as_bool) == Some(true) {
                let command = args
                    .get("command")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("");
                if command.is_empty() {
                    return Err(ToolError::Failed(
                        "bash requires non-empty command".to_owned(),
                    ));
                }
                if command.chars().count() > 8000 {
                    return Err(ToolError::Failed(
                        "command must be at most 8000 characters".to_owned(),
                    ));
                }
                let raw_cwd = args
                    .get("cwd")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .unwrap_or(".");
                let cwd = resolve_cwd(&self.workspace, raw_cwd).map_err(ToolError::Failed)?;
                let info = self
                    .processes
                    .spawn(command, SpawnOptions { cwd })
                    .map_err(ToolError::Failed)?;
                let value = json!({
                    "session_id": info.session_id,
                    "status": "running",
                    "command": command,
                    "note": "manage with process_manage (poll/log/wait/kill)",
                });
                return serde_json::to_string(&value)
                    .map(ToolOutput::text)
                    .map_err(|error| ToolError::Failed(error.to_string()));
            }
            self.inner.run(args).await
        })
    }
}

pub struct ToolExtras {
    pub data_dir: PathBuf,
    pub cwd: PathBuf,
    pub policy: Policy,
    pub processes: Arc<ProcessRegistry>,
    pub browser: Arc<BrowserSession>,
    pub browser_handoff: Arc<BrowserHandoffHub>,
    pub computer: Arc<ComputerController>,
    pub designer: Option<Arc<dyn WidgetDesigner>>,
    pub routine: RoutineJobToolDeps,
    pub mcp: Arc<RwLock<McpManager>>,
    pub mcp_descriptors: Vec<McpToolDescriptor>,
    pub models: Arc<ModelsSubsystem>,
    pub live: Arc<RuntimeSettings>,
    pub pre_approver: Arc<dyn PreApprover>,
    pub start_call: Arc<dyn StartCall>,
    /// Tells the apps that the list of chats changed.
    pub sessions_changed: Arc<dyn Fn() + Send + Sync>,
    pub settled_payment: crate::tools::context::SettledPaymentFn,
}

struct SubsystemAnswerModel<T: Transport> {
    models: Arc<ModelsSubsystem>,
    transport: T,
}

impl<T: Transport> AnswerModel for SubsystemAnswerModel<T> {
    fn answer<'a>(&'a self, prompt: &'a str) -> BoxFuture<'a, Result<String, String>> {
        Box::pin(async move {
            let provider = self
                .models
                .answer_model()
                .ok_or_else(|| "no model configured".to_owned())?;
            let request =
                ModelRequest::new(provider.model_id.clone(), vec![ChatMessage::user(prompt)]);
            stream_chat(&self.transport, &provider, &request, |_| {})
                .await
                .map(|outcome| outcome.text)
                .map_err(|error| error.message)
        })
    }
}

/// Builds the complete registry used by the binary, including every registerable tool.
pub(crate) fn build_composed_registry<T: Transport + Clone + 'static>(
    deps: &RegistryDeps<'_, T>,
    extras: &ToolExtras,
) -> Result<BuiltRegistry, RuntimeError> {
    let processes = extras.processes.clone();
    let workspace = extras.data_dir.clone();
    build_registry_custom(deps, |registry| {
        if let Some(bash) = registry.get("bash") {
            registry
                .replace(Arc::new(ProcessBashTool::new(
                    bash,
                    workspace.clone(),
                    processes.clone(),
                )))
                .map_err(RuntimeError::Tool)?;
        }
        registry
            .register(Arc::new(ProcessManageTool::new(extras.processes.clone())))
            .map_err(RuntimeError::Tool)?;
        registry
            .register(Arc::new(ComputerTool::with_controller(
                extras.computer.clone(),
                extras.data_dir.clone(),
                None,
            )))
            .map_err(RuntimeError::Tool)?;
        registry
            .register(Arc::new(
                BrowserTool::new(extras.data_dir.clone(), extras.browser.clone())
                    .with_readable_roots(vec![extras.cwd.clone(), extras.data_dir.clone()])
                    .with_handoff(extras.browser_handoff.clone())
                    .with_answer_model(Arc::new(SubsystemAnswerModel {
                        models: extras.models.clone(),
                        transport: deps.transport.clone(),
                    })),
            ))
            .map_err(RuntimeError::Tool)?;
        for tool in compose_session_tools(&extras.data_dir) {
            registry.register(tool).map_err(RuntimeError::Tool)?;
        }
        let live_memory = extras.live.clone();
        let base_config = deps.config.clone();
        let memory_source: MemoryConfigSource = Arc::new(move || {
            let state = live_memory.state();
            (
                effective_embeddings(&base_config, &state.search_choice),
                effective_reranker(&base_config, &state.search_choice),
            )
        });
        registry
            .replace(Arc::new(
                SessionsTool::new(extras.data_dir.clone())
                    .with_on_changed(extras.sessions_changed.clone()),
            ))
            .map_err(RuntimeError::Tool)?;
        let memory_path = crate::app::system::memory_dir(deps.config, deps.data_dir);
        registry
            .replace(Arc::new(
                MemoryTool::with_models(extras.data_dir.clone(), memory_path, memory_source)
                    .with_limits(crate::app::system::memory_limits(deps.config)),
            ))
            .map_err(RuntimeError::Tool)?;
        let gate = GateContext::new(extras.data_dir.clone(), extras.policy.clone());
        registry
            .register(Arc::new(CallTool::new(
                gate.clone().with_approver(extras.pre_approver.clone()),
                extras.start_call.clone(),
            )))
            .map_err(RuntimeError::Tool)?;
        let classifier = vault_model_classifier(
            deps.transport.clone(),
            deps.catalog.clone(),
            deps.model_profiles.clone(),
            deps.default_profile.to_owned(),
            (*deps.env).clone(),
            Some(deps.cwd.to_path_buf()),
            extras.models.health.clone(),
        );
        let vault_gate = gate
            .clone()
            .with_approver(extras.pre_approver.clone())
            .with_settled_payment(extras.settled_payment.clone());
        registry
            .replace(Arc::new(
                VaultTool::new(extras.data_dir.clone())
                    .with_browser(extras.browser.clone())
                    .with_gate(vault_gate)
                    .with_classifier(classifier),
            ))
            .map_err(RuntimeError::Tool)?;
        registry
            .register(Arc::new(ClarifyTool::new(gate.clone())))
            .map_err(RuntimeError::Tool)?;
        let mut widget = WidgetTool::new(gate);
        if let Some(designer) = extras.designer.clone() {
            widget = widget.with_designer(designer);
        }
        registry
            .register(Arc::new(widget))
            .map_err(RuntimeError::Tool)?;
        registry
            .register(routine_tool(extras.routine.clone()))
            .map_err(RuntimeError::Tool)?;
        let live_speak = extras.live.clone();
        let speak = SpeakTool::new(SpeakToolDeps {
            data_dir: extras.data_dir.clone(),
            settings: Some(SettingsSource::Dynamic(Arc::new(move || {
                live_speak.voice_settings()
            }))),
            phonon: None,
            http: None,
            command_timeout_ms: None,
        })
        .map_err(RuntimeError::System)?;
        registry
            .register(Arc::new(speak))
            .map_err(RuntimeError::Tool)?;
        let live_transcribe = extras.live.clone();
        let transcribe = create_transcribe_tool(TranscribeToolDeps {
            settings: Some(Arc::new(move || live_transcribe.transcribe_settings())),
            ..TranscribeToolDeps::default()
        });
        registry
            .register(Arc::new(transcribe))
            .map_err(RuntimeError::Tool)?;
        registry
            .register(Arc::new(McpDispatchTool::new(extras.mcp.clone())))
            .map_err(RuntimeError::Tool)?;
        crate::mcp::register_mcp_tools(registry, &extras.mcp_descriptors)
            .map_err(RuntimeError::Tool)?;
        Ok(())
    })
}
