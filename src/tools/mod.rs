//! Tools: what the model may do, what needs the person's word, and the gate every call crosses.
pub mod action_tool;
pub mod actions;
pub mod ask_user;
pub mod base;
pub mod base_compose;
pub mod base_domain;
pub mod base_ui;
pub mod browser;
pub mod call;
pub mod classify;
pub mod computer;
pub mod context;
pub mod gate;
pub mod image_info;
pub mod images;
pub mod media;
pub mod memory;
mod params;
pub(crate) use schema_validate::valid_schema;
pub mod policy;
pub mod process;
pub mod registry;
pub mod run_scope;
pub mod schema_check;
pub mod schema_validate;
pub mod search;
pub mod send_message;
pub mod sessions;
pub mod skill;
pub mod todo;
pub mod todo_followup;
pub mod vault;
mod vault_fill;
mod vault_support;

use std::path::{Path, PathBuf};
use std::sync::Arc;

pub use ask_user::{
    AskDeadline, AskOutcome, AskQuestion, AskRef, Asker, FREE_TEXT_OPTION, NO_ANSWER_NOTE,
    NO_PERSON_NOTE, interpret_answer, question_options, question_text,
};
pub use base_ui::{ClarifyTool, WidgetDesigner, WidgetTool};
pub use call::{CALL_STARTED, CLARIFY_IN_CALL, CallOutcome, CallTool, StartCall};
pub use classify::{Classifier, ClassifyTool, FnClassifier};
pub use context::{
    ApprovalRecovery, GateContext, PreApprovalRequest, PreApprover, SavedToolCall, ToolAbout,
    authorize, gated, gated_value, mark_untrusted, truncate,
};
pub use gate::{BlockStatus, ToolBlocked, policy_gate, policy_gate_result};
pub use memory::MemoryTool;
pub use policy::{
    ActionRule, ApprovalAnswer, McpAccess, PermissionMode, Policy, PolicyOptions, PolicyVerdict,
    ToolRule, normalize_tool_rule, parse_approval_answer, preview_args, record_audit,
};
pub use registry::{ApprovalRequest, Approver, Tool, ToolError, ToolOutput, ToolRegistry};
pub use run_scope::{
    RunScope, ViewFormat, ViewPayload, ViewRef, Viewer, WorkerScopeOptions, current_run_owner,
    current_run_scope, on_run_end, snapshot_run_scope, turn_closed, with_call_scope,
    with_non_interactive_scope, with_provider_session_key, with_run_scope, with_usage_origin,
    with_worker_scope,
};
pub use search::SearchHistoryTool;
pub use send_message::{
    ChannelDelivery, ChannelSender, DeliveryButton, ReactRef, Reactor, SendMessageTool, SendRef,
    SendResult, handle_send_message, strip_silent_messages,
};
pub use sessions::SessionsTool;
pub use skill::{SKILL_TOOL, SkillTool};
pub use todo::TodoTool;
pub use todo_followup::{
    FollowupMessage, FollowupSchedule, TODO_FOLLOWUP_MESSAGE_NAME, TodoFollowupScheduler,
    TodoFollowupState, is_due, load_todo_followup_state, parse_iso_timestamp, parse_state,
    save_todo_followup_state, select_due_items, snapshot_of, todo_followup_notice,
    todo_followup_retry_delay, todo_followup_state_file,
};
pub use vault::VaultTool;

/// The domain tools that work without the gateway: memory, todo and vault.
pub fn extra_tools(data_dir: PathBuf, memory_dir: PathBuf) -> Vec<Arc<dyn Tool>> {
    vec![
        Arc::new(MemoryTool::new(data_dir.clone(), memory_dir)),
        Arc::new(TodoTool::new(data_dir.clone())),
        Arc::new(VaultTool::new(data_dir)),
    ]
}

pub fn register_extra_tools(
    registry: &mut ToolRegistry,
    data_dir: &Path,
    memory_dir: &Path,
) -> Result<(), ToolError> {
    for tool in extra_tools(data_dir.to_path_buf(), memory_dir.to_path_buf()) {
        registry.register(tool)?;
    }
    Ok(())
}

/// Portable tools that need no browser, computer or external process runtime.
pub fn portable_tools(data_dir: PathBuf, memory_dir: PathBuf) -> Vec<Arc<dyn Tool>> {
    let gate = GateContext::new(data_dir.clone(), Policy::new(PolicyOptions::default()));
    let mut tools = base_compose::compose_domain_tools(&data_dir, &memory_dir);
    tools.push(Arc::new(crate::record::RecordTool::new(data_dir.clone())));
    tools.push(Arc::new(
        SkillTool::from_dir(data_dir.join("skills")).with_gate(gate.clone()),
    ));
    tools.extend(base_compose::compose_session_tools(&data_dir));
    tools.extend(base_compose::compose_ui_tools(gate));
    tools
}

pub fn register_portable_tools(
    registry: &mut ToolRegistry,
    data_dir: &Path,
    memory_dir: &Path,
) -> Result<(), ToolError> {
    registry.register_all(portable_tools(
        data_dir.to_path_buf(),
        memory_dir.to_path_buf(),
    ))
}

/// Registers every tool that works without the gateway or external infrastructure.
pub fn register_all(
    registry: &mut ToolRegistry,
    data_dir: &Path,
    memory_dir: &Path,
) -> Result<(), ToolError> {
    register_portable_tools(registry, data_dir, memory_dir)
}
