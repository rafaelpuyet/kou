//! Single policy gate: check + audit fail-closed + execute. Shared by non-interactive lanes;
//! interactive tools go through `context::gated`.
use std::fmt;
use std::path::Path;

use serde_json::Value;

use super::policy::{APPROVAL_UNAVAILABLE_REASON, Policy, PolicyVerdict, record_audit};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BlockStatus {
    PolicyBlocked,
    UserDenied,
    NoResponse,
}

impl BlockStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            BlockStatus::PolicyBlocked => "policy-blocked",
            BlockStatus::UserDenied => "user-denied",
            BlockStatus::NoResponse => "no-response",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolBlocked {
    pub status: BlockStatus,
    pub tool: String,
    pub reason: String,
}

impl ToolBlocked {
    pub fn policy_blocked(tool: impl Into<String>, reason: impl Into<String>) -> Self {
        ToolBlocked {
            status: BlockStatus::PolicyBlocked,
            tool: tool.into(),
            reason: reason.into(),
        }
    }

    pub fn no_response(tool: impl Into<String>, reason: impl Into<String>) -> Self {
        ToolBlocked {
            status: BlockStatus::NoResponse,
            tool: tool.into(),
            reason: reason.into(),
        }
    }

    pub fn user_denied(tool: impl Into<String>, reason: impl Into<String>) -> Self {
        ToolBlocked {
            status: BlockStatus::UserDenied,
            tool: tool.into(),
            reason: reason.into(),
        }
    }

    pub fn into_tool_error(self) -> crate::tools::registry::ToolError {
        crate::tools::registry::ToolError::Denied(self.to_string())
    }
}

impl fmt::Display for ToolBlocked {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let tool = &self.tool;
        let reason = &self.reason;
        match self.status {
            BlockStatus::PolicyBlocked => write!(
                f,
                "policy deny ({tool}): {reason}. Blocked by policy. This action cannot be approved."
            ),
            BlockStatus::UserDenied => write!(
                f,
                "approval denied ({tool}): The person said no. This action is closed across all tools."
            ),
            BlockStatus::NoResponse => write!(
                f,
                "no approval response ({tool}): {reason}. This action remains pending across all tools."
            ),
        }
    }
}

impl std::error::Error for ToolBlocked {}

/// Non-approval tools (memory, skills, routines): audit fail-closed, block `ask`, run the rest.
pub async fn policy_gate<T, F, Fut>(
    policy: &Policy,
    data_dir: Option<&Path>,
    tool: &str,
    args: &Value,
    run: F,
) -> Result<T, ToolBlocked>
where
    F: FnOnce(&PolicyVerdict) -> Fut,
    Fut: std::future::Future<Output = Result<T, ToolBlocked>>,
{
    let mut verdict = policy.check(tool, Some(args));
    let decision = if verdict.mode == super::policy::PermissionMode::Auto {
        "allow"
    } else {
        "deny"
    };
    if let Some(data_dir) = data_dir
        && let Err(error) = record_audit(
            data_dir,
            tool,
            decision,
            Some(verdict.mode.as_str()),
            &verdict.reason,
            Some(args),
        )
    {
        verdict = PolicyVerdict {
            mode: super::policy::PermissionMode::Blocked,
            reason: format!("audit failed: {error}"),
            reason_code: None,
            reason_params: None,
        };
    }
    if verdict.mode == super::policy::PermissionMode::Blocked {
        return Err(ToolBlocked::policy_blocked(tool, verdict.reason));
    }
    if verdict.mode == super::policy::PermissionMode::Ask {
        return Err(ToolBlocked::no_response(tool, APPROVAL_UNAVAILABLE_REASON));
    }
    run(&verdict).await
}

/// Check + audit fail-closed for one synchronous-free action.
pub fn policy_gate_result(
    policy: &Policy,
    data_dir: Option<&Path>,
    tool: &str,
    args: &Value,
) -> Result<PolicyVerdict, ToolBlocked> {
    let mut verdict = policy.check(tool, Some(args));
    let decision = if verdict.mode == super::policy::PermissionMode::Auto {
        "allow"
    } else {
        "deny"
    };
    if let Some(data_dir) = data_dir
        && let Err(error) = record_audit(
            data_dir,
            tool,
            decision,
            Some(verdict.mode.as_str()),
            &verdict.reason,
            Some(args),
        )
    {
        verdict = PolicyVerdict {
            mode: super::policy::PermissionMode::Blocked,
            reason: format!("audit failed: {error}"),
            reason_code: None,
            reason_params: None,
        };
    }
    match verdict.mode {
        super::policy::PermissionMode::Blocked => {
            Err(ToolBlocked::policy_blocked(tool, verdict.reason))
        }
        super::policy::PermissionMode::Ask => {
            Err(ToolBlocked::no_response(tool, APPROVAL_UNAVAILABLE_REASON))
        }
        super::policy::PermissionMode::Auto => Ok(verdict),
    }
}
