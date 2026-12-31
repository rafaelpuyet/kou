//! Full tool registry for the runtime: base, extra, record, manual, Google, codemode, subagents.
use std::path::Path;
use std::sync::{Arc, RwLock};

use crate::codemode::constants::CODEMODE_CORE_TOOL_NAMES;
use crate::config::Config;
use crate::config::model_profiles::{ModelProfiles, current_model_profiles, find_model_profile_id};
use crate::integrations::{GoogleService, create_google_tools};
use crate::llm::catalog::ProviderCatalog;
use crate::llm::stream::Transport;
use crate::manual::ManualContext;
use crate::manual::register_manual_tools;
use crate::mcp::{McpManager, register_mcp_tools as register_mcp_tool_adapters};
use crate::record::tool::register_record_tool;
use crate::routine::DREAMING_NAME;
use crate::subagents::delivery::NoticeScheduler;
use crate::subagents::{
    ActiveChangeHandler, DELEGATE_TASK_MAX_SESSIONS, DelegateRuntime, DelegateTaskTool,
    ParentDelivery,
};
use crate::tools::base::{BaseToolsConfig, base_tools_with};
use crate::tools::classify::ClassifyTool;
use crate::tools::send_message::{SendMessageTool, SendRef};
use crate::tools::{GateContext, Policy, SkillTool, ToolError, ToolRegistry, register_extra_tools};

use super::RuntimeError;
use super::classifiers::decision_classifier;
use super::goal_review::{GoalReviewerInputs, create_goal_reviewer};
use super::script_host::{ScriptTools, external_catalog};
use super::subagent_worker::{SubagentWorkerRunner, WorkerServices};
use super::system::{memory_dir, memory_limits};

pub(crate) type RegistrySlot = Arc<RwLock<Option<Arc<ToolRegistry>>>>;

pub(crate) struct BuiltRegistry {
    pub(crate) registry: Arc<ToolRegistry>,
    pub(crate) subagents: DelegateRuntime,
    pub(crate) subagent_delivery: Arc<ParentDelivery>,
}

/// Registers the MCP tools already discovered by a manager without connecting to any server.
pub fn register_mcp_tools(
    registry: &mut ToolRegistry,
    manager: &McpManager,
) -> Result<Vec<String>, ToolError> {
    register_mcp_tool_adapters(registry, &manager.catalog())
}

pub(crate) struct RegistryDeps<'a, T: Transport> {
    pub(crate) config: &'a Config,
    pub(crate) cwd: &'a Path,
    pub(crate) data_dir: &'a Path,
    pub(crate) transport: T,
    pub(crate) catalog: &'a ProviderCatalog,
    pub(crate) model_profiles: &'a ModelProfiles,
    pub(crate) default_profile: &'a str,
    pub(crate) env: &'a super::EnvLookup,
    pub(crate) policy: &'a Policy,
    pub(crate) max_iterations: usize,
    pub(crate) mcp: Option<Arc<tokio::sync::RwLock<McpManager>>>,
    pub(crate) subagent_schedule: Option<NoticeScheduler>,
    pub(crate) subagent_on_active: Option<ActiveChangeHandler>,
    pub(crate) worker: WorkerServices,
}

pub(crate) fn build_registry<T: Transport + Clone + 'static>(
    deps: &RegistryDeps<'_, T>,
) -> Result<Arc<ToolRegistry>, RuntimeError> {
    build_registry_custom(deps, |_| Ok(())).map(|built| built.registry)
}

pub(crate) fn build_registry_custom<T: Transport + Clone + 'static>(
    deps: &RegistryDeps<'_, T>,
    customize: impl FnOnce(&mut ToolRegistry) -> Result<(), RuntimeError>,
) -> Result<BuiltRegistry, RuntimeError> {
    let mut registry = ToolRegistry::new();
    registry.set_data_dir(deps.data_dir.to_path_buf());
    let skills = crate::app::system::skills_dirs(deps.cwd, deps.data_dir);
    let mut base = BaseToolsConfig::new(deps.data_dir.to_path_buf());
    base.profile_dir = crate::memory::profile_dir(deps.data_dir);
    base.memory_limits = memory_limits(deps.config);
    base.skills_dirs = skills.clone();
    registry.register_all(base_tools_with(base))?;
    let memory = memory_dir(deps.config, deps.data_dir);
    register_extra_tools(&mut registry, deps.data_dir, &memory)?;
    let skill_gate = GateContext::new(deps.data_dir.to_path_buf(), deps.policy.clone());
    registry.register(Arc::new(SkillTool::new(skills).with_gate(skill_gate)))?;
    register_record_tool(&mut registry, deps.data_dir)?;
    register_manual_tools(&mut registry, &ManualContext::new(deps.data_dir))?;
    registry.register(Arc::new(SendMessageTool::new(
        GateContext::new(deps.data_dir.to_path_buf(), deps.policy.clone()),
        SendRef::silent_channel(),
    )))?;

    let google = Arc::new(GoogleService::from_env(deps.data_dir));
    if google.available() {
        for tool in create_google_tools(google) {
            registry.register(tool)?;
        }
    }

    let classifier = decision_classifier(
        deps.transport.clone(),
        deps.catalog.clone(),
        (*deps.env).clone(),
        &deps.config.decision_model,
        Some(deps.cwd.to_path_buf()),
    );
    let classify: Arc<dyn crate::tools::Tool> = Arc::new(ClassifyTool::new(
        GateContext::new(deps.data_dir.to_path_buf(), deps.policy.clone()),
        classifier,
    ));
    let slot: RegistrySlot = Arc::new(RwLock::new(None));
    let scripts = ScriptTools {
        slot: slot.clone(),
        policy: deps.policy.clone(),
        data_dir: deps.data_dir.to_path_buf(),
        core_names: CODEMODE_CORE_TOOL_NAMES,
        extra_core: std::collections::BTreeMap::from([("classify".to_owned(), classify)]),
        catalog: external_catalog(deps.mcp.clone(), false),
    };
    registry.register(Arc::new(scripts.into_tool()))?;

    let worker = SubagentWorkerRunner {
        transport: deps.transport.clone(),
        catalog: deps.catalog.clone(),
        model_profiles: deps.model_profiles.clone(),
        default_profile: deps.default_profile.to_owned(),
        policy: deps.policy.clone(),
        registry_slot: slot.clone(),
        config: deps.config.clone(),
        cwd: deps.cwd.to_path_buf(),
        data_dir: deps.data_dir.to_path_buf(),
        env: deps.env.clone(),
        max_iterations: deps.max_iterations,
        services: deps.worker.clone(),
        summaries: Default::default(),
    };
    let mut delivery = match deps.subagent_schedule.clone() {
        Some(schedule) => ParentDelivery::new(deps.data_dir, schedule)
            .with_cancel(crate::subagents::state::CancelToken::new()),
        None => ParentDelivery::transcript_only(deps.data_dir),
    };
    if let Ok(store) = crate::subagents::sessions::open_store(deps.data_dir) {
        delivery = delivery.with_store(Arc::new(store));
    }
    let delivery = Arc::new(delivery);
    let reviewer = create_goal_reviewer(GoalReviewerInputs {
        transport: deps.transport.clone(),
        catalog: deps.catalog.clone(),
        cwd: deps.cwd.to_path_buf(),
        model_profiles: deps.model_profiles.clone(),
        default_profile: deps.default_profile.to_owned(),
        env: deps.env.clone(),
        policy: deps.policy.clone(),
        data_dir: deps.data_dir.to_path_buf(),
        slot: slot.clone(),
        mcp: deps.mcp.clone(),
        health: deps
            .worker
            .models
            .as_ref()
            .map(|models| models.health.clone()),
    });
    let resolve_cwd = deps.cwd.to_path_buf();
    let resolve_fallback = deps.model_profiles.clone();
    let names_cwd = deps.cwd.to_path_buf();
    let names_fallback = deps.model_profiles.clone();
    let mut subagents = DelegateRuntime::new(deps.data_dir, Arc::new(worker))
        .with_reviewer(reviewer)
        .with_profile_names_source(Arc::new(move || {
            current_model_profiles(&names_cwd, &names_fallback)
                .values()
                .map(|profile| profile.name.clone())
                .collect()
        }))
        .with_profile_resolver(Arc::new(move |input| {
            let profiles = current_model_profiles(&resolve_cwd, &resolve_fallback);
            find_model_profile_id(&profiles, input)
        }))
        .with_ttl_hours(deps.config.subagents.ttl_hours)
        .with_max_sessions(DELEGATE_TASK_MAX_SESSIONS)
        .with_result_handler(Arc::new({
            let delivery = delivery.clone();
            move |outcome, at, parent| {
                let delivery = delivery.clone();
                Box::pin(async move {
                    delivery
                        .deliver(&outcome, Some(&at), &parent)
                        .await
                        .map(|_| ())
                })
            }
        }));
    if let Some(handler) = deps.subagent_on_active.clone() {
        subagents = subagents.with_on_active_change(handler);
    }
    registry.register(Arc::new(DelegateTaskTool::new(subagents.clone())))?;
    customize(&mut registry)?;
    registry.hide_prefix("manual_");
    registry.hide_prefix("mcp");
    registry.sort_for_model();
    let registry = Arc::new(registry);
    if let Ok(mut guard) = slot.write() {
        *guard = Some(registry.clone());
    }
    Ok(BuiltRegistry {
        registry,
        subagents,
        subagent_delivery: delivery,
    })
}

/// Helper used by routine prompts to detect dreaming runs.
pub(crate) fn is_dreaming(job: &crate::routine::RoutineJob) -> bool {
    job.system == Some(true) && job.name == DREAMING_NAME
}
