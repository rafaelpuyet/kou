//! Active subagents reported by `GET /history`: durable runs still in flight for the chat.
use kou_protocol::{SubagentItem, SubagentsSummary};

use super::router::GatewayState;

pub(crate) fn active_subagents(state: &GatewayState, session_id: &str) -> SubagentsSummary {
    let runs = state
        .data_dir
        .as_deref()
        .and_then(|data_dir| crate::subagents::list_subagent_runs(data_dir).ok())
        .unwrap_or_default();
    let items: Vec<SubagentItem> = runs
        .into_iter()
        .filter(|run| run.parent_session_id.as_deref() == Some(session_id))
        .map(|run| SubagentItem {
            id: run.session_id,
            name: run.name,
        })
        .collect();
    SubagentsSummary {
        active: items.len() as i64,
        items,
    }
}
