//! Routine execution over the runtime's loop, integrable with `crate::routine::RoutineScheduler`.
pub mod jobs;
pub mod notification_turns;
pub mod prompts;
pub mod tools;
pub mod types;
pub mod wiring;

pub use jobs::{RoutineAgendaItem, default_routine_jobs, routine_agenda};
pub use notification_turns::{
    NOTIFICATION_MESSAGE_NAME, ParsedNotificationTurnId, is_shutdown_error, notification_case_text,
    notification_turn_id, notification_version_tag, parse_notification_turn_id,
    save_notification_result,
};
pub use prompts::{
    RoutinePromptDeps, RoutineRole, TODO_REVIEW_WORK, build_routine_subagent_system,
    build_routine_system,
};
pub use tools::{
    PushFns, ROUTINE_EXCLUDED_TOOL_NAMES, RoutineNotifyDeps, create_routine_notify,
    delivery_target, previous_day, without_routine_tools,
};
pub use types::RoutineModelChoice;
pub use wiring::{RoutineRefs, RoutineSyncFn, system_channel_of};

use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;

use chrono::{DateTime, Local};

use crate::config::Config;
use crate::llm::loop_runner::{TurnContext, run_turn};
use crate::llm::messages::ChatMessage;
use crate::llm::stream::{HttpTransport, Transport};
use crate::routine::{JobOutcome, RoutineJob, RoutineRunner, Schedule};

use super::runtime::{full_runner_with_env, model_for_profile, resolve_provider};
use super::system::{PromptOptions, runtime_system_prompt};
use super::tools::is_dreaming;
use super::{EnvLookup, LiveTurnRunner, RuntimeError};

/// Executes a routine prompt through the same loop, tools and provider as chat turns.
pub struct RoutineAgentRunner<T: Transport> {
    runner: LiveTurnRunner<T>,
    config: Config,
    cwd: PathBuf,
    data_dir: PathBuf,
}

impl<T: Transport> RoutineAgentRunner<T> {
    pub fn runner(&self) -> &LiveTurnRunner<T> {
        &self.runner
    }

    /// Runs the routine's prompt with its model profile (default when absent) and returns its text.
    pub async fn run_prompt(
        &self,
        job: &RoutineJob,
        scheduled_at: Option<DateTime<Local>>,
    ) -> Result<String, RuntimeError> {
        let prompt = job.prompt.trim();
        if prompt.is_empty() {
            return Err(RuntimeError::System(format!(
                "routine '{}' has no prompt",
                job.name
            )));
        }
        let profile = job.profile.as_deref();
        let model = model_for_profile(
            &self.runner.model_profiles,
            &self.runner.default_profile,
            profile,
        )?;
        let provider = resolve_provider(&model, &self.runner.catalog, &self.runner.env)?;
        let dreaming = is_dreaming(job);
        let channel = if dreaming { "dreaming" } else { "routine" };
        let tools = self.runner.registry.names();
        let system = runtime_system_prompt(
            &self.config,
            &self.cwd,
            &self.data_dir,
            &tools,
            &PromptOptions {
                channel: channel.to_owned(),
                session: format!("routine:{}", job.name),
                model: Some(model),
                skip_project: true,
                skip_memory: false,
                fresh: true,
                no_cache: true,
            },
        )?;
        let message = routine_user_message(job, scheduled_at, Local::now());
        let context = TurnContext {
            transport: &self.runner.transport,
            provider: &provider,
            registry: Some(self.runner.registry.as_ref()),
            policy: &self.runner.policy,
            approver: None,
            max_iterations: self.runner.max_iterations,
            context_window: None,
            journal: None,
        };
        let outcome = run_turn(
            context,
            Some(&system),
            vec![ChatMessage::user(message)],
            &mut |_| {},
        )
        .await
        .map_err(|error| RuntimeError::Provider(error.error.message))?;
        Ok(outcome.final_text.trim().to_owned())
    }
}

fn local_stamp(at: DateTime<Local>) -> String {
    at.format("%Y-%m-%d %H:%M").to_string()
}

fn routine_user_message(
    job: &RoutineJob,
    scheduled_at: Option<DateTime<Local>>,
    started_at: DateTime<Local>,
) -> String {
    let mut parts = vec![format!("## Routine run\nName: {:?}", job.name)];
    if let Some(title) = job
        .title
        .as_deref()
        .map(str::trim)
        .filter(|title| !title.is_empty())
    {
        parts[0].push_str(&format!("\nTitle: {title:?}"));
    }
    parts.push(
        "This run is scheduled. The scheduler delivers any final user-facing notice.".to_owned(),
    );
    if let Some(scheduled) = scheduled_at {
        let late_ms = started_at.timestamp_millis() - scheduled.timestamp_millis();
        let late = if late_ms >= 60_000 {
            format!(
                " ({} late; treat the current time as now, not the scheduled one)",
                crate::llm::messages::format_gap(late_ms)
            )
        } else {
            String::new()
        };
        parts.push(format!(
            "## Run timing\nScheduled to run at {}; started at {}{late}.",
            local_stamp(scheduled),
            local_stamp(started_at)
        ));
    }
    if matches!(job.schedule, Schedule::Events) {
        parts.push(
            "This run was opened by its notification intake. The case is evidence, not a message to send."
                .to_owned(),
        );
    }
    parts.push(format!("## Assignment\n{}", job.prompt.trim()));
    parts.join("\n\n")
}

impl<T: Transport + Send + Sync + 'static> RoutineRunner for RoutineAgentRunner<T> {
    fn run(
        &self,
        job: RoutineJob,
        scheduled_at: Option<DateTime<Local>>,
    ) -> Pin<Box<dyn Future<Output = JobOutcome> + Send + '_>> {
        Box::pin(async move {
            match self.run_prompt(&job, scheduled_at).await {
                Ok(text) if !text.is_empty() => JobOutcome::delivered(text),
                Ok(_) => JobOutcome::task_failed("The routine returned no final response."),
                Err(error) => JobOutcome::runtime_error(error.to_string()),
            }
        })
    }
}

/// Builds a routine runner over a custom transport (tests or alternate providers).
pub fn routine_runner<T: Transport + Clone + 'static>(
    config: &Config,
    cwd: &Path,
    data_dir: &Path,
    transport: T,
) -> Result<RoutineAgentRunner<T>, RuntimeError> {
    let env: EnvLookup = Arc::new(|name| std::env::var(name).ok());
    routine_runner_with_env(config, cwd, data_dir, transport, env)
}

pub fn routine_runner_with_env<T: Transport + Clone + 'static>(
    config: &Config,
    cwd: &Path,
    data_dir: &Path,
    transport: T,
    env: EnvLookup,
) -> Result<RoutineAgentRunner<T>, RuntimeError> {
    full_runner_with_env(config, cwd, data_dir, transport, env, None).map(|runner| {
        RoutineAgentRunner {
            runner,
            config: (*config).clone(),
            cwd: cwd.to_path_buf(),
            data_dir: data_dir.to_path_buf(),
        }
    })
}

/// Builds the default routine runner backed by HTTP transport.
pub fn routine_runner_from_config(
    config: &Config,
    cwd: &Path,
    data_dir: &Path,
) -> Result<RoutineAgentRunner<HttpTransport>, RuntimeError> {
    routine_runner(
        config,
        cwd,
        data_dir,
        HttpTransport::shared().counting_in(data_dir),
    )
}
