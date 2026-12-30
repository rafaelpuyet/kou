//! Injectable runner dependencies and tick result types.
use std::path::PathBuf;
use std::sync::Arc;

use chrono::{DateTime, Local};
use futures_util::future::BoxFuture;

use super::jobs_types::{RoutineSkillConfigReader, RoutineSkillResolver};
use super::model::{RoutineJob, RoutineView};
use super::script_failure::WakeAgent;
use super::script_runner::RoutineScriptRunner;
use crate::gateway::push::turn_error::TurnErrorInfo;

use super::sessions::{NotificationMarker, RoutineReport, SharedReport, SharedSession};
use crate::tools::policy::Policy;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoutineRunnerTick {
    pub exhausted: bool,
    pub ok: bool,
    pub silent: bool,
    pub message: String,
    pub delivered: bool,
    pub queued: bool,
    pub skip_reason: Option<String>,
    pub failure_kind: Option<String>,
    pub model_skipped: bool,
    pub summary: Option<String>,
    pub scheduled_at: Option<DateTime<Local>>,
}

impl RoutineRunnerTick {
    pub fn failure(ok: bool, message: impl Into<String>, failure_kind: Option<String>) -> Self {
        RoutineRunnerTick {
            exhausted: false,
            ok,
            silent: false,
            message: message.into(),
            delivered: false,
            queued: false,
            skip_reason: None,
            failure_kind,
            model_skipped: false,
            summary: None,
            scheduled_at: None,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct RoutineExecuteOptions {
    pub scheduled_at: Option<DateTime<Local>>,
    pub notification_case: Option<String>,
    pub notification: Option<NotificationMarker>,
    pub report: Option<SharedReport>,
    /// The saved run: the executor keeps its requests and calls here to resume it.
    pub session: Option<SharedSession>,
}

impl RoutineExecuteOptions {
    pub fn ensure_report(&mut self) -> SharedReport {
        self.report
            .get_or_insert_with(|| Arc::new(std::sync::Mutex::new(RoutineReport::default())))
            .clone()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoutineDeliveryTarget {
    pub session_id: String,
    pub view: Option<RoutineView>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChannelDelivery {
    Delivered,
    Queued,
    Failed,
}

impl ChannelDelivery {
    pub fn as_str(self) -> &'static str {
        match self {
            ChannelDelivery::Delivered => "delivered",
            ChannelDelivery::Queued => "queued",
            ChannelDelivery::Failed => "failed",
        }
    }

    pub fn parse(value: &str) -> Self {
        match value {
            "queued" => ChannelDelivery::Queued,
            "failed" => ChannelDelivery::Failed,
            _ => ChannelDelivery::Delivered,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoutineNotification {
    pub status: ChannelDelivery,
    pub error: Option<String>,
}

pub type RoutineExecuteFn = Arc<
    dyn Fn(RoutineJob, String, RoutineExecuteOptions) -> BoxFuture<'static, Result<String, String>>
        + Send
        + Sync,
>;

pub type RoutineNotifyFn = Arc<
    dyn Fn(
            String,
            RoutineDeliveryTarget,
        ) -> BoxFuture<'static, Result<Option<RoutineNotification>, String>>
        + Send
        + Sync,
>;

pub type RoutineReportErrorFn = Arc<dyn Fn(TurnErrorInfo) + Send + Sync>;
pub type RoutineTraceFn = Arc<dyn Fn(String, String) -> Result<(), String> + Send + Sync>;
pub type RoutineNowFn = Arc<dyn Fn() -> String + Send + Sync>;
pub type RoutineStopFn = Arc<dyn Fn() -> bool + Send + Sync>;
pub type RoutineModelErrorFn = Arc<dyn Fn(Option<&str>) -> Option<String> + Send + Sync>;

#[derive(Clone)]
pub struct RoutineRunnerDeps {
    pub data_dir: PathBuf,
    pub recover_sessions: bool,
    pub agent_id: String,
    pub workdir_root: Option<PathBuf>,
    pub main_model: Option<String>,
    pub get_model_error: Option<RoutineModelErrorFn>,
    pub skills_dir: Option<Vec<PathBuf>>,
    pub read_skill: Option<RoutineSkillResolver>,
    pub read_config: Option<RoutineSkillConfigReader>,
    pub execute: Option<RoutineExecuteFn>,
    pub notify: Option<RoutineNotifyFn>,
    /// Retries a saved result that could not be delivered.
    pub health: Option<Arc<crate::app::ProfileHealth>>,
    pub report_error: Option<RoutineReportErrorFn>,
    pub wake_agent: Option<WakeAgent>,
    pub run_script: Option<Arc<dyn RoutineScriptRunner>>,
    pub policy: Option<Policy>,
    pub script_timeout_ms: Option<u64>,
    pub now: Option<RoutineNowFn>,
    pub stopping: Option<RoutineStopFn>,
    pub trace: Option<RoutineTraceFn>,
}

impl Default for RoutineRunnerDeps {
    fn default() -> Self {
        RoutineRunnerDeps {
            data_dir: PathBuf::new(),
            recover_sessions: false,
            agent_id: String::new(),
            workdir_root: None,
            main_model: None,
            get_model_error: None,
            skills_dir: None,
            read_skill: None,
            read_config: None,
            execute: None,
            notify: None,
            health: None,
            report_error: None,
            wake_agent: None,
            run_script: None,
            policy: None,
            script_timeout_ms: None,
            now: None,
            stopping: None,
            trace: None,
        }
    }
}

impl RoutineRunnerDeps {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        RoutineRunnerDeps {
            data_dir: data_dir.into(),
            ..RoutineRunnerDeps::default()
        }
    }
}

pub type RoutineSyncDeps = RoutineRunnerDeps;
