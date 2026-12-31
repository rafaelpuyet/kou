//! Runtime composition: builds the agent turn engine, the complete tool registry, the routine
//! scheduler/runner, MCP connections, review/curator wiring hooks and the live settings state.
mod browser;
mod call_start;
mod calls;
pub mod gateway;
mod gateway_approvers;
mod hooks;
pub mod live;
pub mod mcp;
pub mod recovery;
pub mod routine;
mod routine_notices;
pub mod routine_service;
mod runtime;
mod subagent_events;
mod subagents;
pub mod tools;

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use tokio::sync::{Notify, RwLock};

use crate::app::bootstrap::AppBase;
use crate::app::config::read_raw_config_sync;
use crate::app::subagent_worker::WorkerServices;
use crate::app::system::{skills_dirs, sync_skills};
use crate::app::tools::RegistryDeps;
use crate::app::turn::{NoticeCompaction, TurnEngine, select_model};
use crate::app::{ApprovalDesignerAdapter, WidgetDesignerAdapter};
use crate::app::{
    EnvLookup, LiveTurnRunner, PromptOptions, ReviewHook, RuntimeSettings, model_designer,
    model_summarizer, runtime_system_prompt, service_review_hook,
};
use crate::config::model_profiles::{DEFAULT_MODEL_PROFILE_ID, ModelProfiles};
use crate::gateway::push::approvals::ApprovalDesigner;
use crate::integrations::GoogleService;
use crate::llm::catalog::ProviderCatalog;
use crate::llm::loop_bounds::resolve_max_iterations;
use crate::llm::providers::installation_catalog;
use crate::llm::stream::{HttpTransport, Transport};
use crate::mcp::TransportFactory;
use crate::review::ReviewConfig;
use crate::subagents::{DelegateRuntime, ParentDelivery};
use crate::tools::base_ui::WidgetDesigner;
use crate::tools::browser::{BrowserHandoffHub, BrowserSession};
use crate::tools::computer::ComputerController;
use crate::tools::process::ProcessRegistry;
use crate::tools::registry::ToolRegistry;

use gateway::GatewayBinding;
use mcp::McpRuntime;
use routine::{RoutineAgent, RoutineAgentParts};
use routine_service::RoutineRuntime;
use tools::{ToolExtras, build_composed_registry};

/// Injectable composition options: environment lookup and MCP transport factory (test seams).
#[derive(Clone, Default)]
pub struct ComposeOptions {
    pub env: Option<EnvLookup>,
    pub mcp_factory: Option<TransportFactory>,
}

/// The fully composed runtime shared with the gateway and the background loops.
pub struct ComposedRuntime<T: Transport> {
    pub base: Arc<AppBase>,
    pub engine: Arc<TurnEngine<T>>,
    pub registry: Arc<ToolRegistry>,
    pub processes: Arc<ProcessRegistry>,
    pub browser: Arc<BrowserSession>,
    pub browser_handoff: Arc<BrowserHandoffHub>,
    pub computer: Arc<ComputerController>,
    pub skills_dirs: Vec<PathBuf>,
    pub models: Arc<crate::app::models::ModelsSubsystem>,
    pub live: Arc<RuntimeSettings>,
    pub binding: GatewayBinding,
    pub designer: Arc<dyn ApprovalDesigner>,
    pub google: Arc<GoogleService>,
    pub mcp: Arc<RwLock<crate::mcp::McpManager>>,
    pub mcp_runtime: McpRuntime,
    pub routine: Arc<RoutineRuntime<T>>,
    pub subagents: DelegateRuntime,
    pub(crate) subagent_delivery: Arc<ParentDelivery>,
}

/// Builds the complete runtime over an injected transport (HTTP in the binary, scripted in tests).
pub async fn compose_with_transport<T: Transport + Clone + 'static>(
    base: Arc<AppBase>,
    transport: T,
    options: ComposeOptions,
) -> Result<ComposedRuntime<T>, String> {
    compose_with_transport_browser(base, transport, options, None).await
}

/// Same composition with an injected browser session (test seam for browser-backed tools).
pub async fn compose_with_transport_browser<T: Transport + Clone + 'static>(
    base: Arc<AppBase>,
    transport: T,
    options: ComposeOptions,
    browser: Option<Arc<BrowserSession>>,
) -> Result<ComposedRuntime<T>, String> {
    compose_inner(base, transport, options, browser, None).await
}

async fn compose_inner<T: Transport + Clone + 'static>(
    base: Arc<AppBase>,
    transport: T,
    options: ComposeOptions,
    browser: Option<Arc<BrowserSession>>,
    probe: Option<Arc<dyn crate::connectors::ProbeTransport>>,
) -> Result<ComposedRuntime<T>, String> {
    let config = base.config.clone();
    let data_dir = base.data_dir.clone();
    let cwd = base.cwd.clone();
    let env: EnvLookup = options
        .env
        .clone()
        .unwrap_or_else(|| Arc::new(|name| std::env::var(name).ok()));
    sync_skills(&cwd, &data_dir);
    let skills = skills_dirs(&cwd, &data_dir);
    let live = Arc::new(RuntimeSettings::new(&config, &data_dir));
    let catalog: ProviderCatalog = installation_catalog(&cwd);
    let model_profiles: ModelProfiles = config.model_profiles.clone();
    let default_profile = DEFAULT_MODEL_PROFILE_ID.to_owned();
    let max_iterations = resolve_max_iterations(|name| env(name));
    let policy = base.policy.clone();
    let models = hooks::build_models(&config, &data_dir, &cwd, probe);
    crate::gateway::models_live::install_models(&data_dir, models.clone());
    let designer = model_designer(
        transport.clone(),
        catalog.clone(),
        models.clone(),
        default_profile.clone(),
        env.clone(),
    );
    let widget_designer: Arc<dyn WidgetDesigner> =
        Arc::new(WidgetDesignerAdapter::new(designer.clone()));
    let approval_designer: Arc<dyn ApprovalDesigner> =
        Arc::new(ApprovalDesignerAdapter::new(designer));

    let raw_config = read_raw_config_sync(&cwd);
    let env_map: BTreeMap<String, String> = std::env::vars().collect();
    let mcp_configs = mcp::server_configs(&raw_config, &data_dir, &env_map);
    let manager = mcp::new_manager(options.mcp_factory.clone());
    crate::gateway::mcp_live::install_mcp_manager(&data_dir, manager.clone());
    if !mcp_configs.is_empty() {
        mcp::connect_mcp(&manager, &mcp_configs).await;
    }
    let mcp_descriptors = mcp::descriptors(&manager).await;
    let mcp_runtime = mcp::build_runtime(manager.clone(), cwd.clone(), data_dir.clone());

    let processes = Arc::new(ProcessRegistry::new());
    let browser = browser.unwrap_or_else(|| browser::browser_session(&data_dir));
    let browser_handoff = Arc::new(BrowserHandoffHub::new(browser.clone(), None));
    let computer = Arc::new(ComputerController::default_backend());
    let statuses = Arc::new(Mutex::new(Vec::new()));
    let sync = Arc::new(Notify::new());
    let refs = crate::app::routine::RoutineRefs::new();
    let binding = GatewayBinding::new();
    binding.set_browser_handoff(browser_handoff.clone());
    let subagent_on_active = Some(binding.subagent_active_handler());
    let approver = Some(binding.approver());
    let pre_approver = binding.pre_approver();
    let subagent_schedule = binding.subagent_scheduler();
    let stopping = Arc::new(AtomicBool::new(false));

    let make_parts = |registry: Arc<ToolRegistry>, subagents| RoutineAgentParts {
        subagents,
        config: config.clone(),
        cwd: cwd.clone(),
        data_dir: data_dir.clone(),
        transport: transport.clone(),
        catalog: catalog.clone(),
        model_profiles: model_profiles.clone(),
        default_profile: default_profile.clone(),
        env: env.clone(),
        registry,
        policy: policy.clone(),
        max_iterations,
        skills_dirs: skills.clone(),
        designer: Some(widget_designer.clone()),
        statuses: statuses.clone(),
        sync: sync.clone(),
        refs: refs.clone(),
        live: live.clone(),
        stopping: stopping.clone(),
        approver: approver.clone(),
        pre_approver: Some(pre_approver.clone()),
        health: models.health.clone(),
        memory_opts: base.memory_opts.clone(),
    };
    let placeholder_agent = RoutineAgent::new(make_parts(Arc::new(ToolRegistry::new()), None));
    let routine_deps = placeholder_agent.routine_tool_deps(None);

    let extras = ToolExtras {
        data_dir: data_dir.clone(),
        cwd: cwd.clone(),
        policy: policy.clone(),
        processes: processes.clone(),
        browser: browser.clone(),
        browser_handoff: browser_handoff.clone(),
        computer: computer.clone(),
        designer: Some(widget_designer.clone()),
        routine: routine_deps,
        mcp: manager.clone(),
        mcp_descriptors,
        models: models.clone(),
        live: live.clone(),
        pre_approver: pre_approver.clone(),
        start_call: binding.start_call(),
        sessions_changed: {
            let binding = binding.clone();
            Arc::new(move || {
                if let Some(events) = binding.events() {
                    let _ = crate::gateway::push::messages::sessions_changed(&events);
                }
            })
        },
        settled_payment: {
            let binding = binding.clone();
            Arc::new(move |payment, result, reason| {
                binding
                    .events()
                    .map(|events| {
                        crate::gateway::push::vault_uses::settled_payment(
                            &events, payment, result, reason,
                        )
                    })
                    .unwrap_or(crate::vault::SettledPayment::Missing)
            })
        },
    };
    let summarizer = model_summarizer(
        transport.clone(),
        catalog.clone(),
        model_profiles.clone(),
        default_profile.clone(),
        env.clone(),
    );
    let built = build_composed_registry(
        &RegistryDeps {
            config: &config,
            cwd: &cwd,
            data_dir: &data_dir,
            transport: transport.clone(),
            catalog: &catalog,
            model_profiles: &model_profiles,
            default_profile: &default_profile,
            env: &env,
            policy: &policy,
            max_iterations,
            mcp: Some(manager.clone()),
            subagent_schedule: Some(subagent_schedule),
            subagent_on_active,
            worker: WorkerServices {
                approver: approver.clone(),
                summarizer: Some(summarizer.clone()),
                models: Some(models.clone()),
                live: Some(live.clone()),
            },
        },
        &extras,
    )
    .map_err(|error| error.to_string())?;
    let registry = built.registry;
    let subagents = built.subagents;
    let subagent_delivery = built.subagent_delivery;

    crate::util::timezone::set_timezone(&crate::config::resolve_timezone(&config.timezone));
    let selected = select_model(&model_profiles, &default_profile, None);
    let model =
        (!selected.model.is_empty() && selected.model_error.is_none()).then_some(selected.model);
    let system = runtime_system_prompt(
        &config,
        &cwd,
        &data_dir,
        &registry.names(),
        &PromptOptions {
            model,
            ..PromptOptions::default()
        },
    )
    .map_err(|error| error.to_string())?;
    let review_hook: Option<Arc<dyn ReviewHook>> = if ReviewConfig::from_config(&config).enabled {
        Some(service_review_hook(
            &config,
            &cwd,
            &data_dir,
            transport.clone(),
            catalog.clone(),
            models.clone(),
            env.clone(),
        ))
    } else {
        None
    };
    let runner = LiveTurnRunner {
        transport: transport.clone(),
        catalog: catalog.clone(),
        model_profiles: model_profiles.clone(),
        default_profile: default_profile.clone(),
        registry: registry.clone(),
        policy: policy.clone(),
        system,
        max_iterations,
        env: env.clone(),
        review_hook,
    };
    let engine = hooks::build_engine(
        runner,
        &config,
        &cwd,
        &data_dir,
        live.clone(),
        summarizer,
        &binding,
        models.clone(),
    );
    let google = base.google.clone();
    hooks::install_reload_hooks(&engine, &live, google.clone(), manager.clone(), &data_dir);

    let agent = RoutineAgent::new(make_parts(registry.clone(), Some(subagents.clone())));
    refs.set_executor(agent.executor());
    let notify = binding.routine_notify();
    let routine = Arc::new(RoutineRuntime::new(
        agent,
        notify,
        binding.clone(),
        Arc::new(NoticeCompaction(engine.clone())),
    ));
    attach_profile_health_notices(&models, &binding);
    Ok(ComposedRuntime {
        base,
        engine,
        registry,
        processes,
        browser,
        browser_handoff,
        computer,
        skills_dirs: skills,
        models,
        live,
        binding,
        designer: approval_designer,
        google,
        mcp: manager,
        mcp_runtime,
        routine,
        subagents,
        subagent_delivery,
    })
}

fn profile_display_name(models: &crate::app::models::ModelsSubsystem, profile_id: &str) -> String {
    models
        .model_profiles()
        .get(profile_id)
        .map(|profile| profile.name.clone())
        .unwrap_or_else(|| profile_id.to_owned())
}

fn attach_profile_health_notices(
    models: &Arc<crate::app::models::ModelsSubsystem>,
    binding: &GatewayBinding,
) {
    use kou_protocol::{NoticeCode, TextParam, TextParams};
    let weak = Arc::downgrade(models);
    let notify_binding = binding.clone();
    models
        .health
        .set_notify(Arc::new(move |profile_id, session, reason| {
            let weak = weak.clone();
            let binding = notify_binding.clone();
            Box::pin(async move {
                let name = weak
                    .upgrade()
                    .map(|models| profile_display_name(&models, &profile_id))
                    .unwrap_or(profile_id);
                let mut params = TextParams::new();
                params.insert("profile".to_owned(), TextParam::Text(name));
                if let Some(reason) = reason
                    && let Ok(value) = serde_json::to_value(reason)
                    && let Some(code) = value.as_str()
                {
                    params.insert("reason".to_owned(), TextParam::Text(code.to_owned()));
                }
                binding.push_notice(
                    &session,
                    "The model profile is unavailable.",
                    NoticeCode::ModelUnavailable,
                    Some(params),
                )
            })
        }));
    let weak = Arc::downgrade(models);
    let error_binding = binding.clone();
    models.health.set_routine_error(Arc::new(
        move |session, job, attempt, profile_id, reason| {
            let name = weak
                .upgrade()
                .map(|models| profile_display_name(&models, &profile_id))
                .unwrap_or(profile_id);
            let mut params = TextParams::new();
            params.insert("job".to_owned(), TextParam::Text(job));
            params.insert("attempt".to_owned(), TextParam::Text(attempt.to_string()));
            params.insert("profile".to_owned(), TextParam::Text(name));
            if let Ok(value) = serde_json::to_value(reason)
                && let Some(code) = value.as_str()
            {
                params.insert("reason".to_owned(), TextParam::Text(code.to_owned()));
            }
            let (code, text) = if attempt < 3 {
                (
                    NoticeCode::RoutineRetry,
                    "Model unavailable. Retrying in five minutes.",
                )
            } else {
                (
                    NoticeCode::RoutineExhausted,
                    "The routine failed after three attempts.",
                )
            };
            error_binding.push_notice(&session, text, code, Some(params));
        },
    ));
}

/// Builds the complete runtime over the real HTTP transport.
pub async fn compose_http(
    base: Arc<AppBase>,
    options: ComposeOptions,
) -> Result<ComposedRuntime<HttpTransport>, String> {
    let transport = HttpTransport::shared().counting_in(&base.data_dir);
    compose_inner(
        base,
        transport,
        options,
        None,
        Some(Arc::new(crate::connectors::ReqwestProbeTransport)),
    )
    .await
}
