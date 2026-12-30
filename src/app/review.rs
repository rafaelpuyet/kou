//! Post-turn self-review hook: the runner notifies it after a successful turn, never on errors.
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;

use crate::app::models::ModelsSubsystem;
use crate::config::Config;
use crate::config::model_profiles::{DEFAULT_MODEL_PROFILE_ID, ModelProfiles, model_ref_for};
use crate::llm::catalog::ProviderCatalog;
use crate::llm::loop_runner::{TurnContext, TurnEvent, run_turn};
use crate::llm::providers::{ResolvedProvider, resolve};
use crate::llm::relay_session::with_provider_session_key;
use crate::llm::stream::Transport;
use crate::memory::MemoryLimits;
use crate::review::{
    DefaultReviewSink, LoadTranscript, ReviewConfig, ReviewContext, ReviewDeps, ReviewGenerator,
    ReviewModelChoice, ReviewModelResolver, ReviewRequest, ReviewService,
};
use crate::session::{SessionStore, TranscriptMessage};
use crate::storage::open_db;
use crate::tools::base::{BaseToolsConfig, base_tools_with};
use crate::tools::registry::{Tool, ToolError, ToolOutput, ToolRegistry};
use crate::tools::{Policy, PolicyOptions};

struct TrackedReviewTool {
    inner: Arc<dyn Tool>,
    tracker: crate::review::ReviewTracker,
}

impl Tool for TrackedReviewTool {
    fn name(&self) -> &str {
        self.inner.name()
    }

    fn description(&self) -> String {
        self.inner.description()
    }

    fn parameters(&self) -> serde_json::Value {
        self.inner.parameters()
    }

    fn run<'a>(
        &'a self,
        args: serde_json::Value,
    ) -> futures_util::future::BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            if let Some(previous) = self.tracker.already_applied(self.name(), &args) {
                return Ok(ToolOutput::text(
                    serde_json::json!({"ok": true, "alreadyApplied": previous}).to_string(),
                ));
            }
            let output = self.inner.run(args.clone()).await?;
            let result = serde_json::from_str::<serde_json::Value>(&output.content)
                .unwrap_or_else(|_| serde_json::Value::String(output.content.clone()));
            self.tracker.record_write(self.name(), &args, &result);
            Ok(output)
        })
    }
}

fn reviewer_registry(
    data_dir: &Path,
    memory_dir: &Path,
    skills_dirs: &[PathBuf],
    limits: MemoryLimits,
    tracker: crate::review::ReviewTracker,
) -> Result<Arc<ToolRegistry>, String> {
    let mut registry = ToolRegistry::new();
    registry
        .register(Arc::new(
            crate::tools::SkillTool::new(skills_dirs.to_vec()).with_can_reset(false),
        ))
        .map_err(|error| error.to_string())?;
    let mut config = BaseToolsConfig::new(data_dir.to_path_buf());
    config.readable_roots = Some(skills_dirs.to_vec());
    config.writable_roots = skills_dirs.first().map(|dir| vec![dir.clone()]);
    config.protected_write_roots = skills_dirs
        .first()
        .map(|dir| vec![dir.join("kou-ops")])
        .unwrap_or_default();
    config.profile_dir = crate::memory::profile_dir(data_dir);
    config.memory_limits = limits;
    config.skills_dirs = skills_dirs.to_vec();
    config.require_fresh_read_for_edit = true;
    for tool in base_tools_with(config) {
        if matches!(tool.name(), "read" | "write" | "edit") {
            registry.register(tool).map_err(|error| error.to_string())?;
        }
    }
    registry
        .register(Arc::new(
            crate::tools::MemoryTool::new(data_dir, memory_dir).with_limits(limits),
        ))
        .map_err(|error| error.to_string())?;
    registry
        .register(crate::manual::create_manual_tool(
            &crate::manual::ManualContext::new(data_dir),
        ))
        .map_err(|error| error.to_string())?;
    let mut ordered = Vec::new();
    for tool in registry.names() {
        let Some(tool) = registry.get(&tool) else {
            continue;
        };
        if matches!(tool.name(), "write" | "edit" | "memory" | "manual") {
            ordered.push(Arc::new(TrackedReviewTool {
                inner: tool,
                tracker: tracker.clone(),
            }) as Arc<dyn Tool>);
        } else {
            ordered.push(tool);
        }
    }
    let mut tracked = ToolRegistry::new();
    tracked
        .register_all(ordered)
        .map_err(|error| error.to_string())?;
    Ok(Arc::new(tracked))
}

use super::EnvLookup;
use super::system::{memory_dir, memory_limits, skills_dirs};
use crate::tools::with_usage_origin;
use crate::usage::UsageOrigin;

/// What a completed turn leaves for review: the new transcript rows and token usage.
#[derive(Debug, Clone)]
pub struct CompletedTurn {
    pub session_id: String,
    pub turn: Vec<TranscriptMessage>,
    pub output_tokens: u64,
}

pub trait ReviewHook: Send + Sync {
    fn after_turn<'a>(
        &'a self,
        turn: &'a CompletedTurn,
    ) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>>;

    fn after_compaction<'a>(
        &'a self,
        _session_id: &'a str,
    ) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        Box::pin(async {})
    }

    /// Continues the reviews a previous shutdown left waiting.
    fn resume_pending(&self) {}

    fn drain<'a>(&'a self) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        Box::pin(async {})
    }
}

#[derive(Debug, Default)]
pub struct NoopReviewHook;

impl ReviewHook for NoopReviewHook {
    fn after_turn<'a>(
        &'a self,
        _turn: &'a CompletedTurn,
    ) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        Box::pin(async {})
    }
}

/// Default hook: feeds the turn into the ported review service, which handles cadence,
/// persistence, reviewer prompt and report/journal output. The generator calls the same provider.
pub struct ServiceReviewHook {
    service: Arc<ReviewService>,
}

impl ServiceReviewHook {
    pub fn new(service: ReviewService) -> Self {
        ServiceReviewHook {
            service: Arc::new(service),
        }
    }

    pub fn service(&self) -> &Arc<ReviewService> {
        &self.service
    }
}

impl ReviewHook for ServiceReviewHook {
    fn after_turn<'a>(
        &'a self,
        turn: &'a CompletedTurn,
    ) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        Box::pin(async move {
            if turn.output_tokens > 0 {
                self.service
                    .add_output_tokens(turn.output_tokens as i64, Some(&turn.session_id));
            }
            let ctx = ReviewContext {
                session_id: Some(turn.session_id.clone()),
                cancelled: None,
            };
            self.service.after_turn(&turn.turn, &ctx).await;
        })
    }

    fn after_compaction<'a>(
        &'a self,
        session_id: &'a str,
    ) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        Box::pin(async move {
            let ctx = ReviewContext {
                session_id: Some(session_id.to_owned()),
                cancelled: None,
            };
            self.service.force_review(&ctx).await;
        })
    }

    fn resume_pending(&self) {
        self.service.resume_pending();
    }

    fn drain<'a>(&'a self) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        Box::pin(self.service.drain())
    }
}

fn resolve_review_model(
    profiles: &ModelProfiles,
    default_profile: &str,
    session_profile: Option<&str>,
) -> (String, Option<String>, Option<u64>) {
    let profile = session_profile
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .and_then(|id| profiles.get(id))
        .or_else(|| profiles.get(default_profile));
    let Some(profile) = profile else {
        return (String::new(), None, None);
    };
    let model = model_ref_for(&profile.primary);
    let fallback = profile
        .fallback
        .as_ref()
        .map(model_ref_for)
        .filter(|value| !value.is_empty());
    (model, fallback, profile.primary.context_window)
}

pub(super) fn session_profile(data_dir: &Path, session_id: &str) -> Option<String> {
    let store = SessionStore::open(open_db(data_dir).ok()?);
    store
        .session(session_id)
        .ok()
        .flatten()
        .and_then(|session| session.model_profile)
}

fn resolve_for_generation(
    model: &str,
    catalog: &ProviderCatalog,
    env: &EnvLookup,
) -> Result<ResolvedProvider, String> {
    resolve(model, catalog, |name| env(name), None).map_err(|error| error.to_string())
}

async fn run_review_generation<T: Transport>(
    transport: &T,
    catalog: &ProviderCatalog,
    env: &EnvLookup,
    request: &ReviewRequest,
    registry: &ToolRegistry,
) -> Result<String, String> {
    let policy = Policy::new(PolicyOptions::default());
    let mut last_error = String::new();
    let candidates =
        std::iter::once(Some(request.model.clone())).chain(request.fallback.clone().map(Some));
    for model in candidates.flatten() {
        let trimmed = model.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(provider) = resolve_for_generation(trimmed, catalog, env) else {
            last_error = format!("no provider available for model '{trimmed}'");
            continue;
        };
        let context = TurnContext {
            transport,
            provider: &provider,
            registry: Some(registry),
            policy: &policy,
            approver: None,
            max_iterations: 16,
            context_window: None,
            journal: None,
        };
        let messages = request.messages.clone();
        let mut on_event = |_: &TurnEvent| {};
        let run = run_turn(context, Some(&request.system), messages, &mut on_event);
        let run = with_provider_session_key(
            format!("review:{}", request.session_id),
            with_usage_origin(UsageOrigin::System, run),
        );
        match run.await {
            Ok(outcome) => {
                request.tracker.record_steps(&outcome.messages)?;
                return Ok(outcome.final_text);
            }
            Err(error) => last_error = error.error.message,
        }
    }
    Err(if last_error.is_empty() {
        "no model is configured for review".to_owned()
    } else {
        last_error
    })
}

/// Builds the default review hook backed by `ReviewService` and the runner's own provider.
pub fn service_review_hook<T: Transport + Clone + 'static>(
    config: &Config,
    cwd: &Path,
    data_dir: &Path,
    transport: T,
    catalog: ProviderCatalog,
    models: Arc<ModelsSubsystem>,
    env: EnvLookup,
) -> Arc<dyn ReviewHook> {
    let data_dir_owned = data_dir.to_path_buf();
    let health = models.health.clone();
    let review_dir = data_dir.to_path_buf();
    let resolve: ReviewModelResolver = Arc::new(move |session_id: Option<&str>| {
        let profile = session_id.and_then(|id| session_profile(&data_dir_owned, id));
        let (model, fallback, context_window) = resolve_review_model(
            &models.model_profiles(),
            DEFAULT_MODEL_PROFILE_ID,
            profile.as_deref(),
        );
        ReviewModelChoice {
            error: model
                .is_empty()
                .then(|| "no model configured for review".to_owned()),
            model,
            fallback,
            context_window,
        }
    });

    let limits = memory_limits(config);
    let review_data_dir = data_dir.to_path_buf();
    let review_memory_dir = memory_dir(config, data_dir);
    let review_skills_dirs = skills_dirs(cwd, data_dir);
    let generator: ReviewGenerator = Arc::new(move |request: ReviewRequest| {
        let transport = transport.clone();
        let catalog = catalog.clone();
        let env = env.clone();
        let health = health.clone();
        let review_dir = review_dir.clone();
        let data_dir = review_data_dir.clone();
        let memory_dir = review_memory_dir.clone();
        let skills_dirs = review_skills_dirs.clone();
        Box::pin(async move {
            let registry = reviewer_registry(
                &data_dir,
                &memory_dir,
                &skills_dirs,
                limits,
                request.tracker.clone(),
            )?;
            let profile = session_profile(&review_dir, &request.session_id)
                .unwrap_or_else(|| DEFAULT_MODEL_PROFILE_ID.to_owned());
            health
                .run(
                    &profile,
                    run_review_generation(&transport, &catalog, &env, &request, &registry),
                    &request.session_id,
                )
                .await
        })
    });

    let load: LoadTranscript = Arc::new(|data_dir: &Path, session_id: &str| {
        let store = SessionStore::open(open_db(data_dir).map_err(|error| error.to_string())?);
        store
            .load_transcript(session_id)
            .map_err(|error| error.to_string())
    });

    let service = ReviewService::new(ReviewDeps {
        data_dir: data_dir.to_path_buf(),
        memory_dir: memory_dir(config, data_dir).to_string_lossy().into_owned(),
        skills_dirs: skills_dirs(cwd, data_dir),
        memory_limits: Some(limits),
        review_config: ReviewConfig::from_config(config),
        resolve_model: Some(resolve),
        generator,
        load_transcript: Some(load),
        sink: Arc::new(DefaultReviewSink),
        run_curator: None,
    });
    Arc::new(ServiceReviewHook::new(service))
}
