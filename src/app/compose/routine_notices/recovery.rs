//! What a restart does with the notification runs, turns and cases that were open.
use std::collections::BTreeSet;
use std::sync::Arc;

use crate::app::turn::TurnResume;
use crate::llm::stream::Transport;
use crate::routine::{
    NOTIFICATION_MESSAGE_NAME, NotificationCase, NotificationInboxJob, NotificationMarker,
    RoutineJob, RoutinePhase, RoutineSession, get_notification_case, list_active_routine_sessions,
    list_dispatched_notification_cases, mark_notification_dispatched, notification_case_text,
    notification_session, save_routine_session,
};
use crate::session::{
    TurnCheckpoint, TurnCheckpointStore, TurnOwner, create_turn_checkpoint_store,
};

use super::super::routine_service::RoutineRuntime;
use super::for_chat;

impl<T: Transport + Clone + 'static> RoutineRuntime<T> {
    /// After a restart, what was running goes on and the rest of the cases taken return to the
    /// queue.
    pub(in crate::app::compose) fn recover_notifications(self: &Arc<Self>, records: &[RoutineJob]) {
        let mut handled = BTreeSet::new();
        for session in list_active_routine_sessions(&self.agent.data_dir).unwrap_or_default() {
            self.recover_run(records, session, &mut handled);
        }
        self.recover_turns(records, &mut handled);
        for job in records.iter().filter(|job| job.notifications.is_some()) {
            let inbox = NotificationInboxJob::from_job(job);
            let taken = list_dispatched_notification_cases(&self.agent.data_dir, &inbox);
            for item in taken.unwrap_or_default() {
                let marker = NotificationMarker {
                    id: item.id,
                    revision: item.revision,
                };
                let last = notification_session(&self.agent.data_dir, &job.name, &marker);
                let finished =
                    matches!(last, Ok(Some(last)) if last.phase == RoutinePhase::Complete);
                if !finished && !handled.contains(&(marker.id.clone(), marker.revision)) {
                    let reason = Some("the notification turn was interrupted");
                    self.release(job, &marker.id, marker.revision, reason);
                }
            }
        }
    }

    fn recover_run(
        self: &Arc<Self>,
        records: &[RoutineJob],
        session: RoutineSession,
        handled: &mut BTreeSet<(String, i64)>,
    ) {
        let Some(marker) = session.notification.clone() else {
            return;
        };
        let configured = records.iter().find(|job| job.name == session.job);
        let active = configured.filter(|job| !job.paused && job.notifications.is_some());
        let same = active.filter(|job| {
            session.definition.as_ref().is_none_or(|definition| {
                definition.created_at == job.created_at && definition.updated_at == job.updated_at
            })
        });
        let resumed = same.is_some_and(|job| self.dispatch_again(job, &marker));
        if resumed {
            handled.insert((marker.id, marker.revision));
            return;
        }
        let reason = if active.is_none() {
            "the notification routine is not active"
        } else {
            "the notification run could not be resumed"
        };
        let owner = session.definition.as_ref().or(configured);
        if let Some(job) = owner.filter(|job| job.notifications.is_some()) {
            self.release(job, &marker.id, marker.revision, Some(reason));
        }
        let closed = RoutineSession {
            phase: RoutinePhase::Complete,
            ..session
        };
        let _ = save_routine_session(&self.agent.data_dir, &closed);
    }

    fn dispatch_again(self: &Arc<Self>, job: &RoutineJob, marker: &NotificationMarker) -> bool {
        let inbox = NotificationInboxJob::from_job(job);
        let current = get_notification_case(&self.agent.data_dir, &inbox, &marker.id);
        let Ok(Some(item)) = current else {
            return false;
        };
        if item.revision != marker.revision {
            return false;
        }
        let _ =
            mark_notification_dispatched(&self.agent.data_dir, &inbox, &marker.id, marker.revision);
        self.dispatch_notification(job, item).unwrap_or(false)
    }

    fn recover_turns(
        self: &Arc<Self>,
        records: &[RoutineJob],
        handled: &mut BTreeSet<(String, i64)>,
    ) {
        let store = create_turn_checkpoint_store(&self.agent.data_dir);
        let checkpoints = store.list(TurnOwner::Chat).unwrap_or_default();
        for checkpoint in checkpoints
            .iter()
            .filter(|checkpoint| checkpoint.name.as_deref() == Some(NOTIFICATION_MESSAGE_NAME))
        {
            let found = records.iter().find_map(|job| self.case_of(job, checkpoint));
            let turn = found.as_ref().and_then(|(job, item)| {
                self.notice_turn(job, item, TurnResume::from_checkpoint(checkpoint))
            });
            let (Some((job, item)), Some((turn, runner))) = (found, turn) else {
                let _ = store.clear(&checkpoint.session_id, Some(&checkpoint.turn_id));
                continue;
            };
            handled.insert((item.id.clone(), item.revision));
            let service = self.clone();
            self.track(async move { service.run_in_chat(job, item, turn, runner).await });
        }
    }

    /// The case a saved turn was working on. Its text carries the case, its revision and the
    /// assignment, so an edited routine no longer matches.
    fn case_of(
        &self,
        job: &RoutineJob,
        checkpoint: &TurnCheckpoint,
    ) -> Option<(RoutineJob, NotificationCase)> {
        if job.paused
            || job.notifications.is_none()
            || !for_chat(job)
            || job.session_id.as_deref().map(str::trim) != Some(checkpoint.session_id.as_str())
        {
            return None;
        }
        let inbox = NotificationInboxJob::from_job(job);
        let taken = list_dispatched_notification_cases(&self.agent.data_dir, &inbox).ok()?;
        taken.into_iter().find_map(|item| {
            let item = get_notification_case(&self.agent.data_dir, &inbox, &item.id).ok()??;
            (notification_case_text(job, &item, true) == checkpoint.text)
                .then(|| (job.clone(), item))
        })
    }
}
