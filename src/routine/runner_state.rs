//! Mutable state of one routine run: session persistence, transcript mirroring and failure paths.
use chrono::{DateTime, Local};

use super::RoutineError;
use super::runner_helpers::routine_failure;
use super::runner_types::{RoutineRunnerDeps, RoutineRunnerTick};
use super::schedule::Schedule;
use super::script_failure::report_script_failure;
use super::sessions::{
    NotificationMarker, RoutinePhase, RoutineSession, record_routine_turn, save_routine_session,
};
use crate::session::SessionStore;

pub(super) struct RunState<'a> {
    pub deps: &'a RoutineRunnerDeps,
    pub job: super::model::RoutineJob,
    pub name: String,
    pub destination: String,
    pub session: Option<RoutineSession>,
    pub manual: bool,
    pub dreaming: bool,
    pub notification_case: Option<String>,
    pub scheduled_at: Option<DateTime<Local>>,
    pub notification: Option<NotificationMarker>,
}

pub(super) fn iso_now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

impl RunState<'_> {
    pub fn save(&self) -> Result<(), RoutineError> {
        if let Some(session) = &self.session {
            save_routine_session(&self.deps.data_dir, session)?;
        }
        Ok(())
    }

    pub fn complete(&mut self) -> Result<(), RoutineError> {
        if let Some(session) = &mut self.session {
            session.phase = RoutinePhase::Complete;
        }
        self.save()
    }

    pub fn stopping(&self) -> bool {
        self.deps
            .stopping
            .as_ref()
            .is_some_and(|stopping| stopping())
    }

    pub fn mirror(&self, label: &str, body: &str) -> bool {
        let content = format!("[routine:{} @ {}] {label}: {body}", self.name, iso_now());
        record_routine_turn(&self.deps.data_dir, &self.destination, &content, "routine")
    }

    pub fn mirror_context(&self, context: &str) -> bool {
        let content = format!("[context] {context}");
        record_routine_turn(&self.deps.data_dir, &self.destination, &content, "context")
    }

    pub fn trace(&self, kind: &str, detail: &str) -> Result<(), String> {
        if let Some(trace) = &self.deps.trace {
            return trace(kind.to_owned(), detail.to_owned());
        }
        let db = crate::storage::open_db(&self.deps.data_dir).map_err(|error| error.to_string())?;
        SessionStore::open(db)
            .append_event(kind, detail)
            .map_err(|error| error.to_string())
    }

    pub fn report_error(&self, detail: &str) {
        if let Some(report) = &self.deps.report_error {
            report(routine_failure(detail));
        }
    }

    pub async fn fail(
        &mut self,
        message: impl Into<String>,
        failure_kind: &str,
    ) -> Result<RoutineRunnerTick, RoutineError> {
        let initial = message.into();
        let mut text = initial.clone();
        let stopping = self.stopping();
        let notification_extra = self
            .notification_case
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let mut record_body = text.clone();
        if let Some(extra) = notification_extra {
            record_body.push_str("\n\n");
            record_body.push_str(extra);
        }
        if failure_kind == "script" {
            if !stopping {
                let state_ref = &*self;
                let record = async move { state_ref.mirror("Failed", &record_body) };
                report_script_failure(
                    &self.deps.data_dir,
                    &self.job,
                    &self.destination,
                    record,
                    self.deps.wake_agent.as_ref(),
                )
                .await?;
            }
        } else if !self.mirror("Failed", &record_body) {
            text.push_str(&format!("\n{} could not record the notice", self.name));
        }
        let trace_kind = if failure_kind == "task" {
            "routine_failed"
        } else {
            "routine_error"
        };
        if let Err(error) = self.trace(trace_kind, &text) {
            let extra = format!("\n{} could not record the run event: {error}", self.name);
            text.push_str(&extra);
            crate::log_warn!("[routine] {text}");
        }
        if failure_kind == "task"
            && let Some(session) = &mut self.session
        {
            session.report.get_or_insert_with(Default::default).status = Some("failed".into());
        }
        let resumable = self.notification.is_none()
            && failure_kind != "script"
            && (failure_kind == "waiting" || matches!(self.job.schedule, Schedule::Once { .. }));
        if self.manual || failure_kind == "task" || (!resumable && !stopping) {
            self.complete()?;
        }
        let summary = self
            .session
            .as_ref()
            .and_then(|session| session.report.as_ref())
            .and_then(|report| report.summary.clone());
        let exhausted = self
            .session
            .as_ref()
            .and_then(|session| session.model_failures)
            .unwrap_or(0)
            >= 3;
        Ok(RoutineRunnerTick {
            exhausted,
            ok: false,
            silent: false,
            message: text,
            delivered: false,
            queued: false,
            skip_reason: None,
            failure_kind: Some(if failure_kind == "task" {
                "task".into()
            } else {
                "runtime".into()
            }),
            model_skipped: false,
            summary,
            scheduled_at: self.scheduled_at,
        })
    }
}
