//! Post-turn compaction check kept apart from the turn execution flow.
use std::sync::Arc;

use futures_util::future::BoxFuture;

use crate::agent::system::invalidate_frozen_system;
use crate::gateway::turn::{TurnRequest, TurnRunner};
use crate::llm::stream::Transport;
use crate::session::SessionStore;
use crate::session::token_estimate::EstimableMessage;

use super::compaction::{CompactionInput, check_compaction};
use super::context::{ChosenModel, TurnCancellation, select_model};
use super::engine::{TurnEngine, TurnReport};
use super::report::conversation_gone;
use super::run_state::LastRequest;

impl<T: Transport> TurnEngine<T> {
    /// The review learns from what a summary is about to condense.
    pub(super) async fn review_compacted(&self, session_id: &str) {
        if let Some(hook) = &self.review_hook {
            hook.after_compaction(session_id).await;
        }
    }

    pub(crate) async fn post_turn_compaction(&self, turn: &TurnRequest, report: &mut TurnReport) {
        let Some(last_request) = report.last_request.take() else {
            return;
        };
        self.compact_chat(
            &turn.sessions,
            &report.agent_id,
            &report.chosen,
            report.context_window,
            Some(last_request),
        )
        .await;
    }

    async fn compact_after_notice(&self, sessions: &SessionStore, session_id: &str) {
        let profile = sessions
            .session(session_id)
            .ok()
            .flatten()
            .and_then(|session| session.model_profile);
        let chosen = select_model(
            &self.active_model_profiles(),
            &self.default_profile,
            profile.as_deref(),
        );
        if chosen.model_error.is_some() {
            return;
        }
        let window = chosen.window_for(&chosen.model, self.context_window.as_ref(), &self.cwd);
        self.compact_chat(sessions, session_id, &chosen, window, None)
            .await;
    }

    async fn compact_chat(
        &self,
        sessions: &SessionStore,
        agent_id: &str,
        chosen: &ChosenModel,
        window: u64,
        last_request: Option<LastRequest>,
    ) {
        let system = self.system_for(&chosen.model, agent_id, window, false);
        let Ok(meta) = sessions.meta(agent_id) else {
            return;
        };
        let Ok(transcript) = sessions.load_transcript(agent_id) else {
            return;
        };
        let estimable: Vec<EstimableMessage> = transcript
            .iter()
            .skip(meta.cursor.max(0) as usize)
            .map(EstimableMessage::from)
            .collect();
        let tools = self.tools_estimate();
        let summary = sessions.summary_body(agent_id).unwrap_or_default();
        let result = check_compaction(CompactionInput {
            store: sessions,
            agent_id,
            system: &system,
            summary: &summary,
            chosen,
            last_request,
            messages: &estimable,
            tools: &tools,
            window,
            threshold: self.compaction_threshold(),
            summarizer: self.summarizer.as_ref().map(|value| value.as_ref()),
        })
        .await;
        if result.compacted {
            invalidate_frozen_system(&self.data_dir, Some(agent_id));
            self.review_compacted(agent_id).await;
        }
    }
}

/// Summarizes a chat that received a routine's message, in its turn queue so no turn overlaps.
pub(crate) struct NoticeCompaction<T: Transport>(pub Arc<TurnEngine<T>>);

impl<T: Transport + 'static> TurnRunner for NoticeCompaction<T> {
    fn run<'a>(&'a self, turn: TurnRequest) -> BoxFuture<'a, ()> {
        self.run_with_cancel(turn, TurnCancellation::new())
    }

    fn run_with_cancel<'a>(
        &'a self,
        turn: TurnRequest,
        cancel: TurnCancellation,
    ) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            tokio::select! {
                _ = self.0.compact_after_notice(&turn.sessions, &turn.session_id) => {}
                _ = conversation_gone(&cancel) => {}
            }
        })
    }
}
