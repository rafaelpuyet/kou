//! Feed events for the active subagent list, one per parent chat session that changed.
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

use kou_protocol::{PushEvent, SubagentItem, SubagentsEvent};

use super::gateway::GatewayBinding;
use crate::gateway::devices::now_ms;
use crate::gateway::push::messages::session_of;
use crate::subagents::{ActiveChangeHandler, ActiveSubagent};

pub(super) fn handler(binding: GatewayBinding) -> ActiveChangeHandler {
    let previous: Arc<Mutex<BTreeMap<String, Vec<SubagentItem>>>> =
        Arc::new(Mutex::new(BTreeMap::new()));
    Arc::new(move |items: &[ActiveSubagent]| {
        let mut next: BTreeMap<String, Vec<SubagentItem>> = BTreeMap::new();
        for item in items {
            next.entry(item.session_id.clone())
                .or_default()
                .push(SubagentItem {
                    id: item.id.clone(),
                    name: item.name.clone(),
                });
        }
        let mut changes: Vec<(String, Vec<SubagentItem>)> = Vec::new();
        {
            let mut guard = previous
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let sessions: BTreeSet<String> = guard.keys().chain(next.keys()).cloned().collect();
            for session_id in sessions {
                let before = guard.get(&session_id).cloned().unwrap_or_default();
                let current = next.get(&session_id).cloned().unwrap_or_default();
                if before != current {
                    changes.push((session_id, current));
                }
            }
            *guard = next;
        }
        let Some(state) = binding.state() else {
            return;
        };
        let events = binding.events().or_else(|| state.events.clone());
        let Some(events) = events else {
            return;
        };
        for (session_id, current) in changes {
            let resolved = session_of(&state, Some(&session_id));
            let _ = events.append_new(PushEvent::Subagents(SubagentsEvent {
                id: 0,
                at: now_ms(),
                session_id: Some(resolved),
                active: current.len() as i64,
                items: current,
            }));
        }
    })
}
