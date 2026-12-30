//! The isolated review of the tasks that are due in a chat.
use std::sync::Arc;

use crate::app::routine::RoutineRole;
use crate::app::todo_review::review_notification;
use crate::app::{TodoReviewDeps, TodoReviewOutcome, TodoReviewer};
use crate::gateway::call::call_mode::CALL_STARTED;
use crate::gateway::call::channel::VoiceChannel;
use crate::llm::stream::Transport;
use crate::routine::{
    RoutineDeliveryTarget, RoutineExecuteOptions, RoutineNotifyFn, routine_title,
};
use crate::tools::send_message::SendRef;
use crate::tools::todo::todo_review_owner;
use crate::tools::{RunScope, TODO_FOLLOWUP_MESSAGE_NAME, TodoFollowupScheduler, with_run_scope};
use crate::util::cancel::TurnCancellation;

use super::agent::RoutineAgent;
use super::model::ModelStage;
use super::run_log::RunLog;

impl<T: Transport + Clone + 'static> RoutineAgent<T> {
    async fn review_tasks(
        &self,
        destination: String,
        text: String,
    ) -> Result<TodoReviewOutcome, String> {
        let route = self.route_for(None)?;
        let send_ref = SendRef::silent_channel();
        let registry = self.run_tools(self.routine_tool_deps(None), &send_ref)?;
        let system = self.run_prompt(
            &route.chosen.model,
            &registry,
            RoutineRole::TodoReview,
            None,
        )?;
        let voice = VoiceChannel::new(
            "routine",
            Some(routine_title(
                TODO_FOLLOWUP_MESSAGE_NAME,
                Some("Todo review"),
            )),
        );
        let scope = RunScope {
            voice: Some(voice.clone()),
            session_id: Some(format!("todo-review-{}", crate::util::uuid::random_uuid())),
            routine_name: Some(todo_review_owner(&destination)),
            chat_session_id: Some(destination),
            approver: self.pre_approver.clone(),
            signal: Some(self.stopping.clone()),
            capabilities: Some(route.chosen.capabilities),
            ..RunScope::default()
        };
        let send_ref = voice
            .drive(
                &text,
                &TurnCancellation::new(),
                &|_| {},
                || "interrupted".to_owned(),
                |step| {
                    let send_ref = if step.first {
                        send_ref.clone()
                    } else {
                        SendRef::silent_channel()
                    };
                    let (scope, voice) = (scope.clone(), voice.clone());
                    let (route, registry) = (&route, &registry);
                    let system = if voice.live() {
                        format!("{system}\n{CALL_STARTED}")
                    } else {
                        system.clone()
                    };
                    async move {
                        let scope = RunScope {
                            send_ref: Some(send_ref.clone()),
                            cancel: Some(step.cancel.clone()),
                            ..scope
                        };
                        let log = RunLog::new(
                            self.data_dir.clone(),
                            RoutineExecuteOptions::default(),
                            send_ref.clone(),
                            voice,
                            &step.text(),
                        );
                        let stage = ModelStage {
                            registry,
                            journal: &log,
                            system: &system,
                            max_iterations: self.max_iterations,
                            prefer_fallback: false,
                        };
                        let messages = || log.messages();
                        tokio::select! {
                            answer = with_run_scope(scope, self.answer(route, &stage, &messages)) => {
                                answer.map(|_| send_ref)
                            }
                            _ = step.cancel.cancelled() => Err("interrupted".to_owned()),
                        }
                    }
                },
            )
            .await?;
        Ok(TodoReviewOutcome {
            text: send_ref.staged_text().unwrap_or_default(),
            used: send_ref.used(),
            silent: send_ref.silent(),
        })
    }

    pub fn todo_followup(self: &Arc<Self>, notify: RoutineNotifyFn) -> Arc<TodoFollowupScheduler> {
        let agent = self.clone();
        let reviewer = Arc::new(TodoReviewer::new(TodoReviewDeps {
            data_dir: self.data_dir.clone(),
            run: Arc::new(move |destination, text| {
                let agent = agent.clone();
                Box::pin(async move { agent.review_tasks(destination, text).await })
            }),
            notify: Arc::new(move |text, session_id| {
                let notify = notify.clone();
                Box::pin(async move {
                    let target = RoutineDeliveryTarget {
                        session_id,
                        view: None,
                    };
                    notify(text, target).await.map(review_notification)
                })
            }),
        }));
        Arc::new(TodoFollowupScheduler::new(
            self.data_dir.clone(),
            Arc::new(move |message| {
                let reviewer = reviewer.clone();
                Box::pin(async move {
                    reviewer
                        .run(&message.text, &message.session_id)
                        .await
                        .map(|_| ())
                })
            }),
        ))
    }
}
