//! Wakes a chat so its agent reviews a routine script that broke.
use std::sync::Arc;

use crate::app::is_provider_failure;
use crate::llm::stream::Transport;
use crate::routine::script_failure::WakeAgent;
use crate::session::SessionStore;
use crate::storage::open_db;

use super::super::gateway::GatewayBinding;
use super::agent::RoutineAgent;

impl<T: Transport + Clone + 'static> RoutineAgent<T> {
    /// Answers `false` when the review has to be tried again later.
    pub fn waker(self: &Arc<Self>, binding: GatewayBinding) -> WakeAgent {
        let agent = self.clone();
        Arc::new(move |session, text, started| {
            let agent = agent.clone();
            let binding = binding.clone();
            Box::pin(async move {
                let saved = open_db(&agent.data_dir)
                    .ok()
                    .and_then(|db| SessionStore::open(db).session(&session).ok().flatten())
                    .and_then(|session| session.model_profile);
                let chosen = agent.model_choice(saved.as_deref());
                let profile = chosen.profile.as_deref().unwrap_or(&agent.default_profile);
                if chosen.model_error.is_some() || agent.health.is_down(profile) {
                    return Ok(false);
                }
                started();
                match binding
                    .schedule_turn(session, text, "routine".to_owned())
                    .await
                {
                    Ok(()) => Ok(true),
                    Err(error) => {
                        crate::log_warn!(
                            "[routine] review of a broken script ended with error: {error}"
                        );
                        Ok(!is_provider_failure(&error))
                    }
                }
            })
        })
    }
}
