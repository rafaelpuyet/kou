//! Persisted routine/delivery retries owned by profile health.
use std::path::Path;
use std::sync::Mutex;

use crate::routine::{RoutineSession, save_routine_session};

use super::health::{ProfileHealth, RETRY_DELAY_MS, is_provider_failure};

fn locked(session: &Mutex<RoutineSession>) -> std::sync::MutexGuard<'_, RoutineSession> {
    session
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

impl ProfileHealth {
    /// Waits for the saved retry time; a shutdown cuts the wait and leaves the retry saved.
    pub async fn wait_due(&self, retry_at: Option<i64>) -> Result<(), String> {
        let wait = retry_at.unwrap_or(0) - self.now();
        if wait > 0 {
            tokio::select! {
                () = self.shutdown.cancelled() => {}
                () = (self.sleep)(wait) => {}
            }
        }
        if self.is_stopped() {
            return Err("shutdown".to_owned());
        }
        Ok(())
    }

    /// Records one delivery attempt of a saved result and says whether to send it again.
    pub fn delivery_attempt(
        &self,
        data_dir: &Path,
        session: &mut RoutineSession,
        sent: bool,
    ) -> bool {
        let failures = session.delivery_failures.unwrap_or(0) + 1;
        let retry = !sent && failures < 3;
        session.delivery_failures = retry.then_some(failures);
        session.retry_at = retry.then(|| self.now() + RETRY_DELAY_MS);
        let _ = save_routine_session(data_dir, session);
        retry
    }

    /// Runs a routine model call with at most two persisted five-minute retries.
    pub async fn routine<T, E, F, Fut>(
        &self,
        data_dir: &Path,
        profile: impl Fn() -> String,
        session: &Mutex<RoutineSession>,
        destination: &str,
        mut execute: F,
    ) -> Result<T, E>
    where
        E: std::fmt::Display + From<String>,
        F: FnMut() -> Fut,
        Fut: std::future::Future<Output = Result<T, E>>,
    {
        loop {
            let retry_at = locked(session).retry_at;
            self.wait_due(retry_at).await?;
            let used = profile();
            let error = match self.run(&used, execute(), destination).await {
                Ok(value) => {
                    locked(session).retry_at = None;
                    return Ok(value);
                }
                Err(error) => error,
            };
            let message = error.to_string();
            if self.is_stopped() || !is_provider_failure(&message) {
                return Err(error);
            }
            let (job, failures) = {
                let mut session = locked(session);
                let failures = session.model_failures.unwrap_or(0) + 1;
                session.model_failures = Some(failures);
                if failures < 3 {
                    session.retry_at = Some(self.now() + RETRY_DELAY_MS);
                } else {
                    session.retry_at = None;
                    session.phase = crate::routine::RoutinePhase::Complete;
                }
                let _ = save_routine_session(data_dir, &session);
                (session.job.clone(), failures)
            };
            let handler = self.routine_error.lock().ok().and_then(|slot| slot.clone());
            if let Some(handler) = handler {
                let reason =
                    crate::gateway::push::turn_error::classify_turn_error_text(&message).code;
                handler(destination.to_owned(), job, failures, used, reason);
            }
            if failures >= 3 {
                return Err(error);
            }
        }
    }
}
