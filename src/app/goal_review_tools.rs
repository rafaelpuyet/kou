//! Reviewer tool scope: inspection allowlist plus read-only external tools through codemode.
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

use tokio::sync::RwLock;

use crate::mcp::McpManager;
use crate::subagents::REVIEWER_CODEMODE_CORE_TOOL_NAMES;
use crate::tools::{Policy, Tool};

use super::script_host::{ScriptTools, external_catalog};
use super::tools::RegistrySlot;

pub(super) fn reviewer_codemode(
    slot: RegistrySlot,
    policy: Policy,
    data_dir: PathBuf,
    mcp: Option<Arc<RwLock<McpManager>>>,
) -> Arc<dyn Tool> {
    let scripts = ScriptTools {
        slot,
        policy,
        data_dir,
        core_names: REVIEWER_CODEMODE_CORE_TOOL_NAMES,
        extra_core: BTreeMap::new(),
        catalog: external_catalog(mcp, true),
    };
    Arc::new(scripts.into_tool())
}
