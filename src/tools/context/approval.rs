use std::path::Path;
use std::sync::MutexGuard;

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::llm::loop_bounds::untimed;
use crate::tools::gate::{BlockStatus, ToolBlocked};
use crate::tools::images::materialize_images;
use crate::tools::policy::{
    APPROVAL_UNAVAILABLE_REASON, ApprovalAnswer, PermissionMode, PolicyVerdict, record_audit,
};
use crate::tools::registry::ToolError;
use crate::tools::run_scope::{ResumedApproval, RunScope, assert_turn_open, current_run_scope};
use crate::vault::VaultApproval;

use super::types::{
    ApprovalRecovery, GateContext, PreApprovalRequest, PreApprover, SavedToolCall, ToolAbout,
};
use super::untrusted::{UNTRUSTED_TOOL_NAMES, mark_untrusted, raw_tool_results};

const NON_APPROVAL_REASONS: [(&str, &str); 5] = [
    ("no", "denied by user"),
    ("expired", "The approval request expired without an answer"),
    ("unavailable", "No approver was available"),
    ("interrupted", "The approval request was interrupted"),
    ("unrecognized", "The approval response was not recognized"),
];

fn non_approval_reason(answer: ApprovalAnswer) -> &'static str {
    let key = match answer {
        ApprovalAnswer::No => "no",
        ApprovalAnswer::Expired => "expired",
        ApprovalAnswer::Unavailable => "unavailable",
        ApprovalAnswer::Interrupted => "interrupted",
        ApprovalAnswer::Unrecognized => "unrecognized",
        ApprovalAnswer::Once => "no",
    };
    NON_APPROVAL_REASONS
        .iter()
        .find(|(name, _)| *name == key)
        .map(|(_, reason)| *reason)
        .unwrap_or(NON_APPROVAL_REASONS[4].1)
}

fn absolute_string(path: &std::path::Path) -> String {
    std::path::absolute(path)
        .unwrap_or_else(|_| path.to_path_buf())
        .to_string_lossy()
        .into_owned()
}

pub fn approval_context(ctx: &GateContext) -> String {
    let cwd = std::env::current_dir().unwrap_or_default();
    let payload = json!([
        absolute_string(&ctx.data_dir),
        absolute_string(&cwd),
        ctx.writable_roots
            .iter()
            .map(|path| absolute_string(path))
            .collect::<Vec<_>>(),
        ctx.readable_roots
            .iter()
            .map(|path| absolute_string(path))
            .collect::<Vec<_>>(),
        ctx.memory_dir.as_ref().map(|path| absolute_string(path)),
        ctx.skills_dir,
        ctx.workdir_root.as_ref().map(|path| absolute_string(path)),
        ctx.agent_id,
    ]);
    let bytes = serde_json::to_vec(&payload).unwrap_or_default();
    let digest = Sha256::digest(&bytes);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// A gate without a data directory has nowhere to keep the record.
fn audit(
    ctx: &GateContext,
    name: &str,
    decision: &str,
    mode: &str,
    reason: &str,
    args: &Value,
) -> std::io::Result<()> {
    if ctx.data_dir.as_os_str().is_empty() {
        return Ok(());
    }
    record_audit(
        &ctx.data_dir,
        name,
        decision,
        Some(mode),
        reason,
        Some(args),
    )
}

async fn block(
    ctx: &GateContext,
    name: &str,
    args: &Value,
    status: BlockStatus,
    reason: impl Into<String>,
) -> ToolBlocked {
    let reason = reason.into();
    let mode = if status == BlockStatus::PolicyBlocked {
        "blocked"
    } else {
        "ask"
    };
    let _ = audit(ctx, name, "deny", mode, &reason, args);
    match status {
        BlockStatus::PolicyBlocked => ToolBlocked::policy_blocked(name, reason),
        BlockStatus::UserDenied => ToolBlocked::user_denied(name, reason),
        BlockStatus::NoResponse => ToolBlocked::no_response(name, reason),
    }
}

fn is_cut(scope: Option<&RunScope>) -> bool {
    scope.is_some_and(RunScope::aborted)
}

/// What the person sees besides the raw arguments, and who answers when the caller knows.
#[derive(Default, Clone, Copy)]
pub struct Asked<'a> {
    pub shown: Option<&'a Value>,
    pub about: Option<&'a ToolAbout>,
    pub vault: Option<&'a VaultApproval>,
    pub approver: Option<&'a dyn PreApprover>,
}

async fn approval_answer(
    name: &str,
    ctx: &GateContext,
    args: &Value,
    verdict: &PolicyVerdict,
    scope: Option<&RunScope>,
    asked: Asked<'_>,
) -> Result<ApprovalAnswer, ToolBlocked> {
    if ctx.non_interactive || scope.is_some_and(|scope| scope.non_interactive) {
        return Err(block(
            ctx,
            name,
            args,
            BlockStatus::NoResponse,
            APPROVAL_UNAVAILABLE_REASON,
        )
        .await);
    }
    let resumed = scope.and_then(|scope| scope.resumed_approval.clone());
    if let Some(resumed) = resumed {
        let context = approval_context(ctx);
        let normalized = serde_json::to_value(args).unwrap_or(Value::Null);
        let answer = {
            let mut guard: MutexGuard<'_, ResumedApproval> = resumed
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if guard.used
                || guard.tool != name
                || guard.context != context
                || guard.args != normalized
            {
                None
            } else {
                guard.used = true;
                Some(guard.answer)
            }
        };
        return match answer {
            Some(answer) => Ok(answer),
            None => Err(block(
                ctx,
                name,
                args,
                BlockStatus::NoResponse,
                "The tool context changed since the approval was requested",
            )
            .await),
        };
    }
    let approver = asked
        .approver
        .or_else(|| scope.and_then(|scope| scope.approver.as_deref()))
        .or(ctx.approver.as_deref());
    let Some(approver) = approver else {
        return Err(block(
            ctx,
            name,
            args,
            BlockStatus::NoResponse,
            non_approval_reason(ApprovalAnswer::Unavailable),
        )
        .await);
    };
    let _ = audit(ctx, name, "deny", "ask", &verdict.reason, args);
    let recovery = scope.and_then(|scope| {
        scope
            .tool_call
            .clone()
            .map(|call: SavedToolCall| ApprovalRecovery {
                call,
                session_id: scope
                    .session_id
                    .clone()
                    .or_else(|| scope.chat_session_id.clone()),
                context: approval_context(ctx),
            })
    });
    crate::log_info!("[approval] pending: tool=\"{name}\" ({})", verdict.reason);
    let request = PreApprovalRequest {
        tool: name.to_owned(),
        args: args.clone(),
        shown: asked.shown.cloned(),
        about: asked.about.cloned(),
        vault: asked.vault.cloned(),
        reason: verdict.reason.clone(),
        reason_code: verdict.reason_code,
        reason_params: verdict.reason_params.clone(),
        recovery,
    };
    Ok(untimed(approver.ask(&request)).await)
}

/// Gates one call: turn open, policy check, approval when asked and audit.
pub async fn authorize_asking(
    name: &str,
    ctx: &GateContext,
    args: &Value,
    asked: Asked<'_>,
) -> Result<(), ToolBlocked> {
    assert_turn_open(name, args)?;
    let scope = current_run_scope();
    let resumed = scope
        .as_ref()
        .is_some_and(|scope| scope.resumed_approval.is_some());
    let internal = ctx.ungated && !resumed && name.trim() != "mcp";
    if internal {
        return Ok(());
    }
    let mut verdict = ctx.policy.check(name, Some(args));
    if verdict.mode == PermissionMode::Blocked {
        return Err(block(ctx, name, args, BlockStatus::PolicyBlocked, verdict.reason).await);
    }
    if verdict.mode == PermissionMode::Auto && !resumed {
        audit(ctx, name, "allow", "auto", &verdict.reason, args)
            .map_err(|error| ToolBlocked::policy_blocked(name, format!("audit failed: {error}")))?;
        return Ok(());
    }
    let answer = approval_answer(name, ctx, args, &verdict, scope.as_ref(), asked).await?;
    if answer != ApprovalAnswer::Once {
        let reason = non_approval_reason(answer);
        let status = if answer == ApprovalAnswer::No {
            BlockStatus::UserDenied
        } else {
            BlockStatus::NoResponse
        };
        return Err(block(ctx, name, args, status, reason).await);
    }
    if is_cut(scope.as_ref()) {
        return Err(block(
            ctx,
            name,
            args,
            BlockStatus::NoResponse,
            "The approval request was interrupted",
        )
        .await);
    }
    verdict = ctx.policy.check(name, Some(args));
    if verdict.mode == PermissionMode::Blocked {
        return Err(block(ctx, name, args, BlockStatus::PolicyBlocked, verdict.reason).await);
    }
    audit(ctx, name, "allow", "ask", "approved once by user", args)
        .map_err(|error| ToolBlocked::policy_blocked(name, format!("audit failed: {error}")))?;
    if is_cut(scope.as_ref()) {
        return Err(block(
            ctx,
            name,
            args,
            BlockStatus::NoResponse,
            "The approval request was interrupted",
        )
        .await);
    }
    Ok(())
}

pub async fn authorize(name: &str, ctx: &GateContext, args: &Value) -> Result<(), ToolBlocked> {
    authorize_asking(name, ctx, args, Asked::default()).await
}

pub async fn gated_with_shown<T, F, Fut>(
    name: &str,
    ctx: &GateContext,
    args: &Value,
    shown: &Value,
    vault: Option<VaultApproval>,
    run: F,
) -> Result<T, ToolError>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<T, ToolError>>,
{
    let asked = Asked {
        shown: Some(shown),
        vault: vault.as_ref(),
        ..Asked::default()
    };
    authorize_asking(name, ctx, args, asked)
        .await
        .map_err(ToolBlocked::into_tool_error)?;
    run().await
}

pub async fn gated<T, F, Fut>(
    name: &str,
    ctx: &GateContext,
    args: &Value,
    run: F,
) -> Result<T, ToolError>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<T, ToolError>>,
{
    authorize(name, ctx, args)
        .await
        .map_err(ToolBlocked::into_tool_error)?;
    run().await
}

/// Gated value result: spills inline images and wraps untrusted tool output.
pub async fn gated_value<F, Fut>(
    name: &str,
    ctx: &GateContext,
    args: &Value,
    run: F,
) -> Result<Value, ToolError>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<Value, ToolError>>,
{
    let value = gated(name, ctx, args, run).await?;
    Ok(settle_value(name, &ctx.data_dir, value))
}

/// Spills inline images to files and marks text from outside, unless a script asked for it raw.
fn settle_value(name: &str, data_dir: &Path, value: Value) -> Value {
    let value = materialize_images(data_dir, value);
    if raw_tool_results() {
        value
    } else {
        mark_untrusted(name, &value)
    }
}

/// The same for a tool that already wrote its result as text.
pub(crate) fn settle_text(name: &str, data_dir: &Path, content: String) -> String {
    let foreign = UNTRUSTED_TOOL_NAMES.contains(&name) && !raw_tool_results();
    if !foreign && !content.contains("data:image/") {
        return content;
    }
    let value = serde_json::from_str(&content).unwrap_or(Value::String(content));
    match settle_value(name, data_dir, value) {
        Value::String(text) => text,
        value => value.to_string(),
    }
}
