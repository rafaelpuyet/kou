//! Composition helpers for the tool registry: domain, session and UI tools.
use std::path::Path;
use std::sync::Arc;

use crate::manual::ManualContext;

use super::base_ui::{ClarifyTool, WidgetTool};
use super::context::GateContext;
use super::registry::Tool;
use super::sessions::SessionsTool;

pub fn compose_domain_tools(data_dir: &Path, memory_dir: &Path) -> Vec<Arc<dyn Tool>> {
    let mut tools = super::extra_tools(data_dir.to_path_buf(), memory_dir.to_path_buf());
    tools.push(crate::manual::create_manual_tool(&ManualContext::new(
        data_dir,
    )));
    tools
}

pub fn compose_session_tools(data_dir: &Path) -> Vec<Arc<dyn Tool>> {
    vec![
        Arc::new(SessionsTool::new(data_dir)),
        Arc::new(super::search::SearchHistoryTool::new(data_dir)),
    ]
}

pub fn compose_ui_tools(gate: GateContext) -> Vec<Arc<dyn Tool>> {
    vec![
        Arc::new(ClarifyTool::new(gate.clone())),
        Arc::new(WidgetTool::new(gate)),
    ]
}
