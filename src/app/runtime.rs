//! Full runtime builders: model resolution, complete registry and agent system prompt.
use std::path::Path;
use std::sync::Arc;

use crate::config::Config;
use crate::config::model_profiles::{DEFAULT_MODEL_PROFILE_ID, ModelProfiles, model_ref_for};
use crate::llm::catalog::ProviderCatalog;
use crate::llm::loop_runner::resolve_max_iterations;
use crate::llm::providers::{ResolvedProvider, installation_catalog, resolve};
use crate::llm::stream::Transport;

use super::review::ReviewHook;
use super::system::{PromptOptions, memory_dir, runtime_system_prompt, sync_skills};
use super::tools::{RegistryDeps, build_registry};
use super::{EnvLookup, LiveTurnRunner, RuntimeError, policy_from_config};

pub(crate) fn model_for_profile(
    profiles: &ModelProfiles,
    default_profile: &str,
    profile: Option<&str>,
) -> Result<String, RuntimeError> {
    let id = profile
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .unwrap_or(default_profile);
    let profile = profiles
        .get(id)
        .or_else(|| profiles.get(default_profile))
        .ok_or_else(|| RuntimeError::NoModel(id.to_owned()))?;
    let model = model_ref_for(&profile.primary);
    if model.is_empty() {
        return Err(RuntimeError::NoModel(id.to_owned()));
    }
    Ok(model)
}

pub(crate) fn resolve_provider(
    model: &str,
    catalog: &ProviderCatalog,
    env: &EnvLookup,
) -> Result<ResolvedProvider, RuntimeError> {
    resolve(model, catalog, |name| env(name), None)
        .map_err(|error| RuntimeError::Provider(error.to_string()))
}

/// Builds the complete runtime over any transport, with an optional review hook.
pub fn full_runner<T: Transport + Clone + 'static>(
    config: &Config,
    cwd: &Path,
    data_dir: &Path,
    transport: T,
    review_hook: Option<Arc<dyn ReviewHook>>,
) -> Result<LiveTurnRunner<T>, RuntimeError> {
    let env: EnvLookup = Arc::new(|name| std::env::var(name).ok());
    full_runner_with_env(config, cwd, data_dir, transport, env, review_hook)
}

pub fn full_runner_with_env<T: Transport + Clone + 'static>(
    config: &Config,
    cwd: &Path,
    data_dir: &Path,
    transport: T,
    env: EnvLookup,
    review_hook: Option<Arc<dyn ReviewHook>>,
) -> Result<LiveTurnRunner<T>, RuntimeError> {
    std::fs::create_dir_all(data_dir).map_err(|error| RuntimeError::System(error.to_string()))?;
    let memory = memory_dir(config, data_dir);
    let _ = std::fs::create_dir_all(&memory);
    sync_skills(cwd, data_dir);

    let catalog = installation_catalog(cwd);
    let policy = policy_from_config(config, data_dir);
    let model_profiles = config.model_profiles.clone();
    let default_profile = DEFAULT_MODEL_PROFILE_ID.to_owned();
    let max_iterations = resolve_max_iterations(|name| env(name));
    let registry = build_registry(&RegistryDeps {
        config,
        cwd,
        data_dir,
        transport: transport.clone(),
        catalog: &catalog,
        model_profiles: &model_profiles,
        default_profile: &default_profile,
        env: &env,
        policy: &policy,
        max_iterations,
        mcp: None,
        subagent_schedule: None,
        subagent_on_active: None,
        worker: Default::default(),
    })?;
    let names = registry.names();
    let model = model_for_profile(&model_profiles, &default_profile, None).ok();
    let system = runtime_system_prompt(
        config,
        cwd,
        data_dir,
        &names,
        &PromptOptions {
            model,
            ..PromptOptions::default()
        },
    )?;
    Ok(LiveTurnRunner {
        transport,
        catalog,
        model_profiles,
        default_profile,
        registry,
        policy,
        system,
        max_iterations,
        env,
        review_hook,
    })
}
