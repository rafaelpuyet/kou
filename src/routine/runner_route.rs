//! Routine delivery routing: silence, manual/dreaming mirrors, channel delivery and logs.
use super::RoutineError;
use super::model::RoutineView;
use super::runner_state::RunState;
use super::runner_types::{ChannelDelivery, RoutineDeliveryTarget, RoutineRunnerTick};
use super::sessions::RoutinePhase;
use super::store::load_routine_jobs;
use crate::tools::send_message::is_silent_text;

fn delivery_label(status: ChannelDelivery) -> &'static str {
    match status {
        ChannelDelivery::Delivered => "Delivered to user",
        ChannelDelivery::Queued => "Queued for delivery",
        ChannelDelivery::Failed => "Delivery failed",
    }
}

impl RunState<'_> {
    pub async fn deliver(
        &mut self,
        body: String,
        outcome: Option<&str>,
        view: Option<RoutineView>,
    ) -> Result<RoutineRunnerTick, RoutineError> {
        let mut result = self.route(body, outcome, view).await?;
        if result.summary.is_none() {
            result.summary = self
                .session
                .as_ref()
                .and_then(|session| session.report.as_ref())
                .and_then(|report| report.summary.clone());
        }
        Ok(result)
    }

    async fn route(
        &mut self,
        body: String,
        outcome: Option<&str>,
        view: Option<RoutineView>,
    ) -> Result<RoutineRunnerTick, RoutineError> {
        let silent = self.job.message.is_none()
            && self.job.view.is_none()
            && outcome.is_none()
            && is_silent_text(&body);
        if silent {
            let detail = format!("[routine:{}] output was silent", self.name);
            let _ = self.trace("routine_silent", &detail);
            self.complete()?;
            return Ok(RoutineRunnerTick {
                exhausted: false,
                ok: true,
                silent: true,
                message: body,
                delivered: false,
                queued: false,
                skip_reason: None,
                failure_kind: None,
                model_skipped: false,
                summary: None,
                scheduled_at: self.scheduled_at,
            });
        }
        if self.manual {
            if outcome == Some("skipped") {
                return self.fail(body, "runtime").await;
            }
            if !self.mirror("Recovered manual result", &body) {
                let message = format!("{} could not record its recovered manual result", self.name);
                return self.fail(message, "runtime").await;
            }
            self.complete()?;
            return Ok(RoutineRunnerTick {
                exhausted: false,
                ok: true,
                silent: true,
                message: String::new(),
                delivered: false,
                queued: false,
                skip_reason: None,
                failure_kind: None,
                model_skipped: false,
                summary: None,
                scheduled_at: self.scheduled_at,
            });
        }
        if self.dreaming {
            if outcome == Some("skipped") {
                return self.fail(body, "runtime").await;
            }
            if !self.mirror("Dreaming note", &body) {
                let message = format!("{} could not record its note", self.name);
                return self.fail(message, "runtime").await;
            }
            self.complete()?;
            return Ok(RoutineRunnerTick {
                exhausted: false,
                ok: true,
                silent: true,
                message: String::new(),
                delivered: false,
                queued: false,
                skip_reason: None,
                failure_kind: None,
                model_skipped: false,
                summary: None,
                scheduled_at: self.scheduled_at,
            });
        }
        let mut status = ChannelDelivery::Failed;
        let mut delivery_error = None;
        loop {
            if let (Some(health), Some(session)) = (&self.deps.health, &self.session)
                && let Err(error) = health.wait_due(session.retry_at).await
            {
                delivery_error.get_or_insert(error);
                break;
            }
            if self.deleted_while_retrying() {
                self.complete()?;
                return Ok(RoutineRunnerTick {
                    exhausted: false,
                    ok: true,
                    silent: true,
                    message: String::new(),
                    delivered: false,
                    queued: false,
                    skip_reason: None,
                    failure_kind: None,
                    model_skipped: false,
                    summary: None,
                    scheduled_at: self.scheduled_at,
                });
            }
            if let Some(session) = &mut self.session {
                session.phase = RoutinePhase::Delivering;
                session.output = Some(body.clone());
            }
            self.save()?;
            let target = RoutineDeliveryTarget {
                session_id: self.destination.clone(),
                view: view.clone(),
            };
            (status, delivery_error) = match &self.deps.notify {
                None => (ChannelDelivery::Failed, None),
                Some(notify) => match notify(body.clone(), target).await {
                    Ok(Some(notification)) => (notification.status, notification.error),
                    Ok(None) => (ChannelDelivery::Delivered, None),
                    Err(error) => (ChannelDelivery::Failed, Some(error)),
                },
            };
            let sent = status != ChannelDelivery::Failed;
            if !sent {
                if let Some(session) = &mut self.session {
                    session.phase = RoutinePhase::Output;
                }
                self.save()?;
            }
            let again = match (&self.deps.health, &mut self.session) {
                (Some(health), Some(session)) => {
                    health.delivery_attempt(&self.deps.data_dir, session, sent)
                }
                _ => false,
            };
            if !again {
                break;
            }
        }
        if status == ChannelDelivery::Failed {
            let detail = format!(
                "{} delivery failed: {}",
                self.name,
                delivery_error.as_deref().unwrap_or("no delivery confirmed")
            );
            if !self.stopping() {
                self.report_error(&detail);
            }
            let mut tick = self.fail(detail, "delivery").await?;
            tick.summary = Some(body);
            return Ok(tick);
        }
        let delivered = status == ChannelDelivery::Delivered;
        let queued = status == ChannelDelivery::Queued;
        let label = if outcome == Some("skipped") {
            "Skipped"
        } else {
            delivery_label(status)
        };
        let mut message = body.clone();
        let mut ok = outcome.is_none() && delivery_error.is_none();
        let recorded = self.mirror(label, &body);
        if recorded
            && (self.job.message.is_some() || self.job.view.is_some())
            && let Some(context) = self
                .job
                .context
                .as_deref()
                .map(str::trim)
                .filter(|context| !context.is_empty())
        {
            let _ = self.mirror_context(context);
        }
        if !recorded {
            message = format!("{} could not record the notice", self.name);
        }
        if let Some(error) = &delivery_error {
            message = format!("{} could not record the notice: {error}", self.name);
        }
        let kind = if outcome == Some("skipped") {
            "routine_skip"
        } else if ok && recorded {
            match status {
                ChannelDelivery::Delivered => "routine_delivered",
                ChannelDelivery::Queued => "routine_queued",
                ChannelDelivery::Failed => "routine_error",
            }
        } else {
            "routine_error"
        };
        let detail = if ok && recorded {
            format!("[routine:{}] {label}", self.name)
        } else {
            message.clone()
        };
        if let Err(error) = self.trace(kind, &detail) {
            ok = false;
            message.push_str(&format!(
                "\n{} could not record the run event: {error}",
                self.name
            ));
            crate::log_warn!("[routine] {message}");
        }
        if delivered || queued {
            self.complete()?;
        }
        Ok(RoutineRunnerTick {
            exhausted: false,
            ok: ok && recorded,
            silent: false,
            message,
            delivered,
            queued,
            skip_reason: None,
            failure_kind: None,
            model_skipped: false,
            summary: None,
            scheduled_at: self.scheduled_at,
        })
    }

    fn deleted_while_retrying(&self) -> bool {
        self.session
            .as_ref()
            .and_then(|session| session.delivery_failures)
            .is_some_and(|failures| failures > 0)
            && load_routine_jobs(&self.deps.data_dir)
                .is_ok_and(|jobs| !jobs.iter().any(|job| job.name == self.name))
    }
}
