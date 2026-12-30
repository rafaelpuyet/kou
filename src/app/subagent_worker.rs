//! Subagent turn runner: one worker round over the same turn engine as the chat.
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use futures_util::future::BoxFuture;
use tokio::task::JoinHandle;

use crate::config::Config;
use crate::config::model_profiles::{ModelProfiles, current_model_profiles};
use crate::gateway::event_store::EventStore;
use crate::gateway::turn::TurnRequest;
use crate::llm::catalog::ProviderCatalog;
use crate::llm::stream::Transport;
use crate::session::{SessionStore, Summarizer, create_turn_checkpoint_store};
use crate::session::{TurnCheckpointStore, load_subagent_checkpoint};
use crate::subagents::lifecycle::{TurnRunner as SubagentTurnRunner, WorkerReply, WorkerRequest};
use crate::subagents::state::{CancelToken, PAUSED_FOR_SHUTDOWN};
use crate::subagents::{DELEGATION_SYSTEM, filter_delegate_task_tool_map};
use crate::tools::registry::Approver;
use crate::tools::{Policy, RunScope, ToolRegistry, with_run_scope};

use super::EnvLookup;
use super::compose::live::RuntimeSettings;
use super::models::ModelsSubsystem;
use super::runner::LiveTurnRunner;
use super::tools::RegistrySlot;
use super::turn::{
    TurnCancelKind, TurnCancellation, TurnEngine, TurnOptions, TurnOverrides, TurnResume,
};

/// What the complete runtime adds to a worker: person's approvals, live settings and models.
#[derive(Clone, Default)]
pub(crate) struct WorkerServices {
    pub(crate) approver: Option<Arc<dyn Approver>>,
    pub(crate) summarizer: Option<Arc<dyn Summarizer>>,
    pub(crate) models: Option<Arc<ModelsSubsystem>>,
    pub(crate) live: Option<Arc<RuntimeSettings>>,
}

pub(crate) struct SubagentWorkerRunner<T: Transport> {
    pub(crate) transport: T,
    pub(crate) catalog: ProviderCatalog,
    pub(crate) model_profiles: ModelProfiles,
    pub(crate) default_profile: String,
    pub(crate) policy: Policy,
    pub(crate) registry_slot: RegistrySlot,
    pub(crate) config: Config,
    pub(crate) cwd: PathBuf,
    pub(crate) data_dir: PathBuf,
    pub(crate) env: EnvLookup,
    pub(crate) max_iterations: usize,
    pub(crate) services: WorkerServices,
    /// Summaries still being written after a round, by subagent.
    pub(crate) summaries: Mutex<HashMap<String, JoinHandle<()>>>,
}

impl<T: Transport + Clone + 'static> SubagentWorkerRunner<T> {
    fn engine(&self, routine_owned: bool) -> Result<TurnEngine<T>, String> {
        let registry = self
            .registry_slot
            .read()
            .ok()
            .and_then(|guard| guard.clone())
            .ok_or_else(|| "tool registry is not ready".to_owned())?;
        let mut filtered = ToolRegistry::new();
        let active = registry
            .names()
            .into_iter()
            .filter_map(|name| registry.get(&name).map(|tool| (name, tool)))
            .collect();
        for tool in filter_delegate_task_tool_map(&active, None).into_values() {
            filtered.register(tool).map_err(|error| error.to_string())?;
        }
        filtered.sort_for_model();
        filtered.inherit_hidden(&registry);
        let env = self.env.clone();
        let runner = LiveTurnRunner {
            transport: self.transport.clone(),
            catalog: self.catalog.clone(),
            model_profiles: current_model_profiles(&self.cwd, &self.model_profiles),
            default_profile: self.default_profile.clone(),
            registry: Arc::new(filtered),
            policy: self.policy.clone(),
            system: String::new(),
            max_iterations: self.max_iterations,
            env: env.clone(),
            review_hook: None,
        };
        let options = TurnOptions {
            subagent: true,
            system_suffix: Some(DELEGATION_SYSTEM.to_owned()),
            system_channel: if routine_owned {
                "routine-subagent".to_owned()
            } else {
                "subagent".to_owned()
            },
            skip_project: true,
            skip_memory: routine_owned,
            inactivity_ms: 0,
            ..TurnOptions::default()
        }
        .with_env(|name| env(name));
        let mut engine = TurnEngine::from_runner(runner, self.data_dir.clone());
        if let Some(models) = &self.services.models {
            engine = engine.with_models(models.clone());
        }
        engine = engine
            .configure_prompt(&self.config, self.cwd.clone(), self.data_dir.clone())
            .with_options(options);
        if let Some(summarizer) = &self.services.summarizer {
            engine = engine.with_summarizer(summarizer.clone());
        }
        if let Some(approver) = &self.services.approver {
            engine = engine.with_approver(approver.clone());
        }
        if let Some(live) = &self.services.live {
            engine = engine.with_live_settings(live.clone());
        }
        Ok(engine)
    }

    fn resume_of(&self, request: &WorkerRequest) -> Option<TurnResume> {
        let saved = load_subagent_checkpoint(&self.data_dir, &request.agent_id)?;
        if saved.turn_id == request.run_id {
            return TurnResume::from_checkpoint(&saved);
        }
        let _ = create_turn_checkpoint_store(&self.data_dir).clear(&request.agent_id, None);
        None
    }

    async fn finish_summary(&self, agent_id: &str) {
        let running = self
            .summaries
            .lock()
            .ok()
            .and_then(|mut all| all.remove(agent_id));
        if let Some(running) = running {
            let _ = running.await;
        }
    }

    async fn run_inner(
        &self,
        request: WorkerRequest,
        cancel: CancelToken,
    ) -> Result<WorkerReply, String> {
        self.finish_summary(&request.agent_id).await;
        if cancel.is_cancelled() {
            return Err("cancelled".to_owned());
        }
        let engine = self.engine(request.routine_owned)?;
        let sessions = SessionStore::open(
            crate::storage::open_db(&self.data_dir).map_err(|error| error.to_string())?,
        );
        let turn = TurnRequest {
            session_id: request.agent_id.clone(),
            text: request.task.clone(),
            user_message_id: 0,
            reply_to: None,
            todo: None,
            retry: false,
            name: Some("subagent".to_owned()),
            resume: None,
            voice: None,
            events: Arc::new(EventStore::in_memory().map_err(|error| error.to_string())?),
            sessions: Arc::new(sessions),
        };
        let overrides = TurnOverrides {
            turn_id: Some(request.run_id.clone()),
            profile: request.session.profile.clone(),
            ..TurnOverrides::default()
        };
        let scope = RunScope {
            chat_session_id: Some(request.parent_session_id.clone())
                .filter(|id| !id.trim().is_empty()),
            model_profile: request.session.profile.clone(),
            worker: true,
            ..RunScope::default()
        };
        let stop = TurnCancellation::new();
        let resume = self.resume_of(&request);
        let work = engine.run_turn_with(turn.clone(), stop.clone(), resume, overrides);
        let mut run = Box::pin(with_run_scope(scope, work));
        let result = tokio::select! {
            result = run.as_mut() => result,
            _ = cancel.cancelled() => {
                let reason = cancel.reason().unwrap_or_default();
                let kind = if reason == PAUSED_FOR_SHUTDOWN {
                    TurnCancelKind::Shutdown
                } else {
                    TurnCancelKind::Interrupted
                };
                stop.cancel_with_kind(kind, reason);
                run.as_mut().await
            }
        };
        drop(run);
        if cancel.is_cancelled() {
            return Err("cancelled".to_owned());
        }
        let mut report = result.map_err(|failure| failure.message)?;
        let text = report.text.trim().to_owned();
        let summary = tokio::spawn(async move {
            engine.post_turn_compaction(&turn, &mut report).await;
        });
        if let Ok(mut all) = self.summaries.lock() {
            all.retain(|_, task| !task.is_finished());
            all.insert(request.agent_id, summary);
        }
        Ok(WorkerReply::text(text))
    }
}

impl<T: Transport + Clone + 'static> SubagentTurnRunner for SubagentWorkerRunner<T> {
    fn run<'a>(
        &'a self,
        request: WorkerRequest,
        cancel: CancelToken,
    ) -> BoxFuture<'a, Result<WorkerReply, String>> {
        Box::pin(async move { self.run_inner(request, cancel).await })
    }
}
