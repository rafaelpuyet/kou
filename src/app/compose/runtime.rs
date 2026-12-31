use std::sync::Arc;

use crate::gateway::router::GatewayState;
use crate::gateway::turn::TurnRunner;
use crate::llm::stream::Transport;

use super::ComposedRuntime;
use super::live::SettingsWatch;

impl<T: Transport + Clone + 'static> ComposedRuntime<T> {
    pub fn turn_runner(&self) -> Arc<dyn TurnRunner>
    where
        T: Send + Sync + 'static,
    {
        self.engine.clone()
    }

    /// Attaches the gateway state to approvals, questions, notices and the card designer.
    pub fn bind_gateway(&self, state: &Arc<GatewayState>) {
        if let Some(data_dir) = &state.data_dir {
            crate::gateway::mcp_live::install_mcp_manager(data_dir, self.mcp.clone());
            crate::gateway::recovery::install_approval_recovery(
                data_dir,
                Arc::new(
                    super::recovery::AppRecoveryExecutor::new(
                        self.registry.clone(),
                        self.base.policy.clone(),
                        self.base.data_dir.clone(),
                    )
                    .with_binding(self.binding.clone()),
                ),
            );
        }
        self.binding.bind(state, Some(self.designer.clone()));
    }

    pub fn resume_reviews(&self) {
        if let Some(review) = &self.engine.review_hook {
            review.resume_pending();
        }
    }

    pub async fn drain_reviews(&self) {
        if let Some(review) = &self.engine.review_hook {
            review.drain().await;
        }
    }

    pub async fn restore_calls(&self) {
        let (binding, data_dir) = (self.binding.clone(), self.base.data_dir.clone());
        let restored = tokio::task::spawn_blocking(move || {
            crate::app::call::restore_call_history(&binding, &data_dir)
        })
        .await;
        if let Ok(Err(error)) = restored {
            crate::log_warn!("[call] could not recover incomplete recordings: {error}");
        }
    }

    pub fn start_routines(self: &Arc<Self>) {
        self.routine.start();
    }

    pub fn stop_routines(&self) {
        self.routine.stop();
    }

    pub async fn drain_routines(&self) {
        self.routine.drain().await;
    }

    pub fn start_settings_watch(self: &Arc<Self>) -> SettingsWatch {
        SettingsWatch::new(self.live.clone(), self.base.telemetry.clone())
    }

    pub fn stop_mcp_reload(&self) {
        (self.mcp_runtime.watch_stop)();
        self.mcp_runtime.wiring.stop();
    }

    pub async fn close_mcp(&self) {
        super::mcp::close(&self.mcp).await;
    }

    pub async fn shutdown_tools(&self) {
        for info in self.processes.list() {
            if info.running {
                let _ = self.processes.kill(&info.session_id).await;
            }
        }
        self.browser.close().await;
        self.close_mcp().await;
    }
}
