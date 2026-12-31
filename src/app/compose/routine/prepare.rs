//! The tools and the prompt of a run that works without a person: routines and task reviews.
use std::path::Path;
use std::sync::Arc;

use crate::app::routine::{RoutinePromptDeps, RoutineRole, build_routine_system};
use crate::llm::stream::Transport;
use crate::routine::routine_tool;
use crate::routine::tool_schema::RoutineJobToolDeps;
use crate::subagents::DelegateTaskTool;
use crate::tools::GateContext;
use crate::tools::registry::ToolRegistry;
use crate::tools::send_message::{SendMessageTool, SendRef};

use super::agent::RoutineAgent;

/// They need a person in the chat, or the run gets its own version.
const REPLACED_TOOLS: [&str; 4] = ["clarify", "send_message", "routine", "speak"];

impl<T: Transport + Clone + 'static> RoutineAgent<T> {
    pub(super) fn run_tools(
        &self,
        routine: RoutineJobToolDeps,
        send_ref: &SendRef,
    ) -> Result<ToolRegistry, String> {
        let mut registry = ToolRegistry::new();
        registry.set_data_dir(self.data_dir.clone());
        for name in self.registry.names() {
            if REPLACED_TOOLS.contains(&name.as_str()) {
                continue;
            }
            let Some(mut tool) = self.registry.get(&name) else {
                continue;
            };
            if name == "delegate_task"
                && let Some(subagents) = &self.subagents
            {
                tool = Arc::new(DelegateTaskTool::for_routine(subagents.clone()));
            }
            registry.register(tool).map_err(|error| error.to_string())?;
        }
        registry
            .register(routine_tool(routine))
            .map_err(|error| error.to_string())?;
        registry.sort_for_model();
        let gate = GateContext::new(&self.data_dir, self.policy.clone());
        registry
            .register(Arc::new(SendMessageTool::routine(gate, send_ref.clone())))
            .map_err(|error| error.to_string())?;
        registry.inherit_hidden(&self.registry);
        Ok(registry)
    }

    pub(super) fn run_prompt(
        &self,
        model: &str,
        registry: &ToolRegistry,
        role: RoutineRole,
        draft_root: Option<&Path>,
    ) -> Result<String, String> {
        let current = model.to_owned();
        let default = model.to_owned();
        let deps = RoutinePromptDeps {
            data_dir: self.data_dir.clone(),
            skills_dirs: self.skills_dirs.clone(),
            memory_dir: Some(self.memory_dir.clone()),
            memory_limits: crate::memory::MemoryLimits {
                user: Some(self.config.memory.user_char_limit as usize),
                memory: Some(self.config.memory.memory_char_limit as usize),
            },
            workdir_root: Some(self.cwd.clone()),
            get_model: Box::new(move || current.clone()),
            model_for: Box::new(move |_| crate::app::RoutineModelChoice {
                model: default.clone(),
                ..Default::default()
            }),
        };
        build_routine_system(&deps, model, &registry.names(), role, draft_root)
    }
}
