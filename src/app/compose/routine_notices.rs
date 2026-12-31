//! Notification cases: each one runs isolated or as a turn of its chat, and what a stop cut goes
//! on or returns to the queue.
mod recovery;

use std::pin::Pin;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex, PoisonError};

use crate::app::turn::TurnResume;
use crate::gateway::turn::{TurnRequest, TurnRunner};
use crate::llm::stream::Transport;
use crate::routine::time::now_iso;
use crate::routine::{
    NOTIFICATION_MESSAGE_NAME, NotificationCase, NotificationInboxJob, NotificationMarker,
    RoutineExecuteOptions, RoutineExecution, RoutineJob, append_execution, close_script_failure,
    get_notification_case, notification_case_text, record_routine_turn,
    release_notification_dispatch, report_script_failure, routine_session_destination,
    run_routine_tick, save_notification_result,
};
use crate::session::{TranscriptMessage, TranscriptRole};
use crate::util::cancel::{TurnCancelKind, TurnCancellation};

use super::routine::{job_active, record_notification_execution};
use super::routine_service::RoutineRuntime;

#[derive(Clone, Default)]
enum Admission {
    #[default]
    Waiting,
    Stale(&'static str),
    Superseded,
    Ran,
}

/// The chat turn of one case. The case may change while the chat is busy, so it is checked again
/// right before it runs.
struct NoticeTurn {
    inner: Arc<dyn TurnRunner>,
    check: Box<dyn Fn() -> Option<&'static str> + Send + Sync>,
    admission: Mutex<Admission>,
}

impl NoticeTurn {
    fn admit(&self, admission: Admission) {
        *self
            .admission
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = admission;
    }
}

type TurnFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

impl TurnRunner for NoticeTurn {
    fn run<'a>(&'a self, turn: TurnRequest) -> TurnFuture<'a, ()> {
        Box::pin(async move {
            let _ = self.run_reporting(turn, TurnCancellation::new()).await;
        })
    }

    fn run_reporting<'a>(
        &'a self,
        turn: TurnRequest,
        cancel: TurnCancellation,
    ) -> TurnFuture<'a, Result<(), String>> {
        Box::pin(async move {
            if let Some(reason) = (self.check)() {
                self.admit(Admission::Stale(reason));
                return Ok(());
            }
            self.admit(Admission::Ran);
            if turn.resume.is_none() {
                let mut row = TranscriptMessage::new(TranscriptRole::User, turn.text.clone());
                row.name = turn.name.clone();
                turn.sessions
                    .append_messages(&turn.session_id, &[row])
                    .map_err(|error| error.to_string())?;
            }
            let result = self.inner.run_reporting(turn, cancel.clone()).await;
            if cancel.kind() == Some(TurnCancelKind::Superseded) {
                self.admit(Admission::Superseded);
            }
            result
        })
    }
}

impl<T: Transport + Clone + 'static> RoutineRuntime<T> {
    /// Takes a case out of the queue and runs it on its own; `false` leaves it waiting.
    pub(super) fn dispatch_notification(
        self: &Arc<Self>,
        job: &RoutineJob,
        item: NotificationCase,
    ) -> Result<bool, String> {
        let data_dir = &self.agent.data_dir;
        let Some(job) = job_active(data_dir, &job.name, &job.updated_at) else {
            return Ok(false);
        };
        let current =
            get_notification_case(data_dir, &NotificationInboxJob::from_job(&job), &item.id)
                .map_err(|error| error.to_string())?;
        if current.is_none_or(|current| current.revision != item.revision) {
            return Ok(false);
        }
        if !for_chat(&job) {
            let service = self.clone();
            self.track(async move { service.run_isolated(job, item).await });
            return Ok(true);
        }
        let Some((turn, runner)) = self.notice_turn(&job, &item, None) else {
            return Ok(false);
        };
        let service = self.clone();
        self.track(async move { service.run_in_chat(job, item, turn, runner).await });
        Ok(true)
    }

    fn release(&self, job: &RoutineJob, id: &str, revision: i64, reason: Option<&str>) {
        let inbox = NotificationInboxJob::from_job(job);
        let _ = release_notification_dispatch(&self.agent.data_dir, &inbox, id, revision, reason);
    }

    async fn run_isolated(&self, job: RoutineJob, item: NotificationCase) {
        let started_at = now_iso();
        let options = RoutineExecuteOptions {
            notification_case: Some(notification_case_text(&job, &item, false)),
            notification: Some(marker(&item)),
            ..RoutineExecuteOptions::default()
        };
        match run_routine_tick(job.clone(), &self.deps, Some(options)).await {
            Ok(outcome) => record_notification_execution(
                &self.agent.data_dir,
                &job,
                &started_at,
                &outcome,
                None,
            ),
            Err(error) => {
                let error = error.to_string();
                crate::log_warn!("[routine:{}] notification run failed: {error}", job.name);
                self.release(&job, &item.id, item.revision, Some(&error));
            }
        }
    }

    fn notice_turn(
        &self,
        job: &RoutineJob,
        item: &NotificationCase,
        resume: Option<TurnResume>,
    ) -> Option<(TurnRequest, Arc<dyn TurnRunner>)> {
        let state = self.binding.state()?;
        let sessions = state.sessions.clone()?;
        let session_id = job.session_id.as_deref()?.trim().to_owned();
        sessions.session(&session_id).ok()??;
        let turn = TurnRequest {
            session_id,
            text: notification_case_text(job, item, true),
            user_message_id: 0,
            reply_to: None,
            todo: None,
            retry: false,
            name: Some(NOTIFICATION_MESSAGE_NAME.to_owned()),
            resume,
            voice: None,
            events: state.events.clone()?,
            sessions,
        };
        Some((turn, state.turn_runner.clone()?))
    }

    async fn run_in_chat(
        &self,
        job: RoutineJob,
        item: NotificationCase,
        turn: TurnRequest,
        runner: Arc<dyn TurnRunner>,
    ) {
        let Some(state) = self.binding.state() else {
            return;
        };
        let check = {
            let (data_dir, stopping) = (self.agent.data_dir.clone(), self.stopping.clone());
            let (job, item, sessions) = (job.clone(), item.clone(), turn.sessions.clone());
            move || {
                if stopping.load(Ordering::SeqCst) {
                    return Some("the notification runtime stopped");
                }
                if job_active(&data_dir, &job.name, &job.updated_at).is_none() {
                    return Some("the notification routine changed or is not active");
                }
                let bound = job.session_id.as_deref().unwrap_or("").trim();
                if !matches!(sessions.session(bound), Ok(Some(_))) {
                    return Some("the bound chat does not exist");
                }
                let inbox = NotificationInboxJob::from_job(&job);
                match get_notification_case(&data_dir, &inbox, &item.id) {
                    Ok(Some(current)) if current.revision == item.revision => None,
                    _ => Some("the notification case changed or is gone"),
                }
            }
        };
        let notice = Arc::new(NoticeTurn {
            inner: runner,
            check: Box::new(check),
            admission: Mutex::default(),
        });
        let session_id = turn.session_id.clone();
        let turns = state.push_runtime().turns().clone();
        let result = turns.schedule(state, notice.clone(), turn).await;
        // What a stop cut is recovered at the next start.
        let stopping = self.stopping.load(Ordering::SeqCst);
        let admission = notice
            .admission
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone();
        match (admission, result) {
            (Admission::Ran, Ok(())) => self.save_result(&job, &item, "success"),
            _ if stopping => {}
            (Admission::Stale(reason), _) => {
                self.release(&job, &item.id, item.revision, Some(reason));
            }
            (Admission::Superseded | Admission::Waiting, Err(error)) => {
                self.release(&job, &item.id, item.revision, Some(&error));
            }
            (Admission::Ran, Err(error)) => self.settle_failed(&job, &item, &session_id, &error),
            (Admission::Superseded | Admission::Waiting, Ok(())) => {}
        }
    }

    fn save_result(&self, job: &RoutineJob, item: &NotificationCase, status: &str) {
        let saved = save_notification_result(&self.agent.data_dir, job, &marker(item), status);
        if let Err(error) = saved {
            crate::log_warn!(
                "[routine:{}] notification result not saved: {error}",
                job.name
            );
        }
    }

    /// The failure closes the case and stays in the chat with it.
    fn settle_failed(
        &self,
        job: &RoutineJob,
        item: &NotificationCase,
        session_id: &str,
        error: &str,
    ) {
        let detail = format!("{} failed: {error}", job.name);
        let body = format!("{detail}\n\n{}", notification_case_text(job, item, true));
        self.record_failure(job, session_id, &body);
        self.save_result(job, item, "failed");
        self.save_failed_run(job, session_id, detail);
    }

    fn record_failure(&self, job: &RoutineJob, session_id: &str, body: &str) -> bool {
        let content = format!("[routine:{} @ {}] Failed: {body}", job.name, now_iso());
        record_routine_turn(&self.agent.data_dir, session_id, &content, "routine")
    }

    fn save_failed_run(&self, job: &RoutineJob, session_id: &str, detail: String) {
        crate::log_warn!("[routine:{}] {detail}", job.name);
        let at = now_iso();
        let _ = append_execution(
            &self.agent.data_dir,
            &RoutineExecution {
                job: job.name.clone(),
                started_at: at.clone(),
                ended_at: at,
                ok: false,
                result: None,
                summary: None,
                failure_kind: Some("runtime".to_owned()),
                error: Some(detail),
                skip_reason: None,
                next_run_at: None,
                scheduled_at: None,
                session_id: Some(session_id.to_owned()),
            },
        );
    }

    /// Tells the agent once when a collector breaks, and forgets it when it works again.
    pub(super) async fn collected(&self, job: &RoutineJob, result: Result<(), String>) {
        let data_dir = &self.agent.data_dir;
        let Err(error) = result else {
            let _ = close_script_failure(data_dir, &job.name);
            return;
        };
        if self.stopping.load(Ordering::SeqCst)
            || job_active(data_dir, &job.name, &job.updated_at).is_none()
        {
            return;
        }
        let detail = format!("{} failed: (collector) {error}", job.name);
        let session_id = routine_session_destination(data_dir, job.session_id.as_deref());
        let record = async { self.record_failure(job, &session_id, &detail) };
        let wake = self.deps.wake_agent.as_ref();
        match report_script_failure(data_dir, job, &session_id, record, wake).await {
            Ok(true) => self.save_failed_run(job, &session_id, detail),
            Ok(false) => {}
            Err(error) => crate::log_warn!("[routine:{}] failure not saved: {error}", job.name),
        }
    }
}

fn marker(item: &NotificationCase) -> NotificationMarker {
    NotificationMarker {
        id: item.id.clone(),
        revision: item.revision,
    }
}

fn for_chat(job: &RoutineJob) -> bool {
    job.notifications
        .as_ref()
        .and_then(|config| config.target.as_deref())
        == Some("session")
}
