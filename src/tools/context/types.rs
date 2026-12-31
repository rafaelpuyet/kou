use std::path::PathBuf;
use std::sync::Arc;

use futures_util::future::BoxFuture;
use kou_protocol::{ApprovalReasonCode, PaymentResult, TextParams};
use serde_json::Value;

use crate::tools::policy::{ApprovalAnswer, Policy};
use crate::vault::{SettledPayment, VaultApproval};

/// Marks in the chat what became of a payment, once.
pub type SettledPaymentFn =
    Arc<dyn Fn(&str, PaymentResult, Option<&str>) -> SettledPayment + Send + Sync>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolAbout {
    pub name: String,
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SavedToolCall {
    pub name: String,
    pub input: Value,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ApprovalRecovery {
    pub call: SavedToolCall,
    pub session_id: Option<String>,
    pub context: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PreApprovalRequest {
    pub tool: String,
    pub args: Value,
    pub shown: Option<Value>,
    pub about: Option<ToolAbout>,
    /// A saved account or card about to be used, and how the person picks another of those
    /// offered. `automatic` means the person already allowed this use, so it is not asked.
    pub vault: Option<VaultApproval>,
    pub reason: String,
    pub reason_code: Option<ApprovalReasonCode>,
    pub reason_params: Option<TextParams>,
    pub recovery: Option<ApprovalRecovery>,
}

/// Answers an approval before a tool runs, as the person's channel decides.
pub trait PreApprover: Send + Sync {
    fn ask<'a>(&'a self, request: &'a PreApprovalRequest) -> BoxFuture<'a, ApprovalAnswer>;
}

/// The context a tool gate needs: policy, optional approver and path roots.
#[derive(Clone)]
pub struct GateContext {
    pub data_dir: PathBuf,
    pub policy: Policy,
    pub approver: Option<Arc<dyn PreApprover>>,
    pub non_interactive: bool,
    pub ungated: bool,
    pub writable_roots: Vec<PathBuf>,
    pub readable_roots: Vec<PathBuf>,
    pub memory_dir: Option<PathBuf>,
    pub skills_dir: Option<String>,
    pub workdir_root: Option<PathBuf>,
    pub agent_id: Option<String>,
    pub settled_payment: Option<SettledPaymentFn>,
}

impl GateContext {
    pub fn new(data_dir: impl Into<PathBuf>, policy: Policy) -> Self {
        GateContext {
            data_dir: data_dir.into(),
            policy,
            approver: None,
            non_interactive: false,
            ungated: false,
            writable_roots: Vec::new(),
            readable_roots: Vec::new(),
            memory_dir: None,
            skills_dir: None,
            workdir_root: None,
            agent_id: None,
            settled_payment: None,
        }
    }

    pub fn with_settled_payment(mut self, callback: SettledPaymentFn) -> Self {
        self.settled_payment = Some(callback);
        self
    }

    pub fn with_approver(mut self, approver: Arc<dyn PreApprover>) -> Self {
        self.approver = Some(approver);
        self
    }

    pub fn with_non_interactive(mut self, value: bool) -> Self {
        self.non_interactive = value;
        self
    }

    pub fn with_ungated(mut self, value: bool) -> Self {
        self.ungated = value;
        self
    }

    pub fn with_writable_roots(mut self, roots: Vec<PathBuf>) -> Self {
        self.writable_roots = roots;
        self
    }

    pub fn with_readable_roots(mut self, roots: Vec<PathBuf>) -> Self {
        self.readable_roots = roots;
        self
    }
}
