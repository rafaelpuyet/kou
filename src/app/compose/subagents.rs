//! Subagent runtime hooks over the composed delegates: startup recovery and shutdown.
use crate::llm::stream::Transport;

use super::ComposedRuntime;

impl<T: Transport + Clone + 'static> ComposedRuntime<T> {
    /// Sweeps expired sessions, queues pending notices and resumes runs left in flight.
    pub fn start_subagents(&self) {
        match self.subagents.sweep_expired() {
            Ok(expired) if !expired.is_empty() => {
                crate::log_info!("[subagent] swept {} expired session(s)", expired.len());
            }
            Ok(_) => {}
            Err(error) => crate::log_warn!("[subagent] sweep failed: {error}"),
        }
        let sessions: Vec<String> = crate::subagents::sessions::open_store(&self.base.data_dir)
            .ok()
            .and_then(|store| store.list_sessions().ok())
            .map(|sessions| sessions.into_iter().map(|session| session.id).collect())
            .unwrap_or_default();
        if !sessions.is_empty()
            && let Ok(handle) = tokio::runtime::Handle::try_current()
        {
            let delivery = self.subagent_delivery.clone();
            handle.spawn(async move {
                if let Err(error) = delivery.resume_pending(&sessions).await {
                    crate::log_warn!("[subagent] pending notice resume failed: {error}");
                }
            });
        }
        match self.subagents.resume_runs(|_| true) {
            Ok(resumed) if resumed > 0 => {
                crate::log_info!("[subagent] resumed {resumed} run(s) in flight");
            }
            Ok(_) => {}
            Err(error) => crate::log_warn!("[subagent] resume failed: {error}"),
        }
    }

    pub fn abort_subagents(&self) {
        self.subagent_delivery.stop();
        self.subagents.abort_workers();
    }

    pub async fn drain_subagents(&self) {
        self.subagents.drain().await;
    }
}
