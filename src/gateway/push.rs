//! Per-instance push state: pending approvals, questions, notifications and the turn queue.
//! It lives beside the gateway state so the frozen struct layout keeps working for every caller.
pub mod answer_audio;
pub mod answers;
pub mod approval_details;
pub mod approval_notice;
pub mod approval_snapshot;
pub mod approvals;
pub mod messages;
pub mod notify;
pub mod questions;
pub mod recovery;
pub mod turn_error;
pub mod turn_liveness;
pub mod turn_queue;
pub mod vault_uses;
pub mod voice_uploads;

use std::collections::{HashMap, HashSet};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex, OnceLock};

use self::notify::NotifyService;
use crate::tools::browser::BrowserHandoffHub;

pub use approvals::{
    ApprovalAbout, ApprovalDesigner, ApprovalHandle, ApprovalOutcome, ApprovalRequest,
    ApprovalStart, request_approval, request_approval_with_vault,
};
pub use questions::{AskQuestion, QuestionOutcome, ask};
pub use recovery::{
    RecoveredApproval, RecoveryExecutor, forget_approval_recovery, install_approval_recovery,
};
pub use turn_liveness::{
    TurnInactivityError, TurnLiveness, format_inactivity_ms, resolve_turn_inactivity_ms,
};

/// A transcription backend: returns the trimmed text or `None` when it could not transcribe.
pub type Transcriber = Arc<dyn Fn(&[u8], &str) -> Option<String> + Send + Sync>;

pub struct PushRuntime {
    approvals: Mutex<HashMap<String, approvals::PendingApproval>>,
    active_uploads: Mutex<HashSet<String>>,
    transcriber: Mutex<Option<Transcriber>>,
    designer: Mutex<Option<Arc<dyn ApprovalDesigner>>>,
    notify: Mutex<Option<Arc<NotifyService>>>,
    turns: turn_queue::TurnCoordinator,
    browser: OnceLock<BrowserHandoffHub>,
    recovered: AtomicBool,
}

impl Default for PushRuntime {
    fn default() -> Self {
        Self::new()
    }
}

impl PushRuntime {
    pub fn new() -> Self {
        PushRuntime {
            approvals: Mutex::new(HashMap::new()),
            active_uploads: Mutex::new(HashSet::new()),
            transcriber: Mutex::new(None),
            designer: Mutex::new(None),
            notify: Mutex::new(None),
            turns: turn_queue::TurnCoordinator::new(),
            browser: OnceLock::new(),
            recovered: AtomicBool::new(false),
        }
    }

    pub(crate) fn approvals(
        &self,
    ) -> std::sync::MutexGuard<'_, HashMap<String, approvals::PendingApproval>> {
        self.approvals.lock().expect("approvals")
    }

    pub(crate) fn active_uploads(&self) -> std::sync::MutexGuard<'_, HashSet<String>> {
        self.active_uploads.lock().expect("active uploads")
    }

    pub fn set_transcriber(&self, transcriber: Transcriber) {
        *self.transcriber.lock().expect("transcriber") = Some(transcriber);
    }

    pub fn set_designer(&self, designer: Arc<dyn ApprovalDesigner>) {
        *self.designer.lock().expect("designer") = Some(designer);
    }

    pub fn set_notify(&self, service: Arc<NotifyService>) {
        *self.notify.lock().expect("notify") = Some(service);
    }

    pub(crate) fn designer(&self) -> Option<Arc<dyn ApprovalDesigner>> {
        self.designer.lock().expect("designer").clone()
    }

    pub(crate) fn transcribe(&self, audio: &[u8], name: &str) -> Option<String> {
        let transcriber = self.transcriber.lock().expect("transcriber").clone()?;
        let text = transcriber(audio, name)?;
        let trimmed = text.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_owned())
    }

    pub fn notify(&self, state: &super::router::GatewayState) -> Option<Arc<NotifyService>> {
        let data_dir = state.data_dir.clone()?;
        let mut guard = self.notify.lock().expect("notify");
        if let Some(service) = guard.as_ref() {
            return Some(service.clone());
        }
        let service = Arc::new(NotifyService::new(
            data_dir,
            state.devices.clone(),
            std::env::var("KOU_RELAY_URL").unwrap_or_else(|_| notify::DEFAULT_RELAY.to_owned()),
        ));
        *guard = Some(service.clone());
        Some(service)
    }

    pub fn turns(&self) -> &turn_queue::TurnCoordinator {
        &self.turns
    }

    pub(crate) fn claim_recovery(&self) -> bool {
        self.recovered
            .compare_exchange(
                false,
                true,
                std::sync::atomic::Ordering::AcqRel,
                std::sync::atomic::Ordering::Acquire,
            )
            .is_ok()
    }

    pub(crate) fn browser_cell(&self) -> &OnceLock<BrowserHandoffHub> {
        &self.browser
    }
}
