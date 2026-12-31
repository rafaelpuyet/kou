//! Wiring helpers used while composing the runtime: the shared models subsystem,
//! the turn engine chain and the live reload hooks.
use std::path::Path;
use std::sync::Arc;

use crate::app::models::ModelsSubsystem;
use crate::app::runner::LiveTurnRunner;
use crate::app::turn::{TurnEngine, default_delivery};
use crate::config::Config;
use crate::integrations::GoogleService;
use crate::llm::stream::Transport;
use crate::mcp::McpManager;
use crate::tools::registry::ToolRegistry;

use super::gateway::GatewayBinding;
use super::live::RuntimeSettings;

pub(super) fn build_models(
    config: &Config,
    data_dir: &Path,
    cwd: &Path,
    probe: Option<Arc<dyn crate::connectors::ProbeTransport>>,
) -> Arc<ModelsSubsystem> {
    let mut models = ModelsSubsystem::with_cwd(config, data_dir, cwd);
    if let Some(probe) = probe {
        models = models.with_probe_transport(probe);
    }
    let models = Arc::new(models);
    models.load_stored();
    let refreshing = models.clone();
    tokio::spawn(async move {
        refreshing.refresh_capabilities().await;
    });
    models
}

#[allow(clippy::too_many_arguments)]
pub(super) fn build_engine<T: Transport + Clone + 'static>(
    runner: LiveTurnRunner<T>,
    config: &Config,
    cwd: &Path,
    data_dir: &Path,
    live: Arc<RuntimeSettings>,
    summarizer: Arc<dyn crate::session::Summarizer>,
    binding: &GatewayBinding,
    models: Arc<ModelsSubsystem>,
) -> Arc<TurnEngine<T>> {
    Arc::new(
        TurnEngine::from_runner(runner, data_dir.to_path_buf())
            .configure_prompt(config, cwd.to_path_buf(), data_dir.to_path_buf())
            .with_live_settings(live)
            .with_summarizer(summarizer)
            .with_approver(binding.approver())
            .with_questioner(binding.questioner())
            .with_delivery(default_delivery())
            .with_view_notifier({
                let binding = binding.clone();
                Arc::new(
                    move |turn: &crate::gateway::turn::TurnRequest,
                          title: String,
                          code: String,
                          format: kou_protocol::ViewFormat| {
                        binding.show_turn_view(turn, title, code, format)
                    },
                )
            })
            .with_models(models),
    )
}

pub(super) fn install_reload_hooks<T: Transport + Clone + 'static>(
    engine: &Arc<TurnEngine<T>>,
    live: &Arc<RuntimeSettings>,
    google: Arc<GoogleService>,
    mcp: Arc<tokio::sync::RwLock<McpManager>>,
    data_dir: &Path,
) {
    let weak = Arc::downgrade(engine);
    engine.set_reload_hook(Arc::new(move || {
        let Some(engine) = weak.upgrade() else {
            return;
        };
        let current = engine.active_registry();
        let mut next = ToolRegistry::new();
        next.set_data_dir(engine.data_dir.clone());
        for name in current.names() {
            if matches!(name.as_str(), "gmail" | "calendar") || name.starts_with("mcp__") {
                continue;
            }
            if let Some(tool) = current.get(&name) {
                let _ = next.register(tool);
            }
        }
        let descriptors = mcp
            .try_read()
            .map(|guard| guard.catalog())
            .unwrap_or_default();
        let _ = crate::mcp::register_mcp_tools(&mut next, &descriptors);
        if google.available() {
            for tool in crate::integrations::create_google_tools(Arc::clone(&google)) {
                let _ = next.register(tool);
            }
        }
        next.inherit_hidden(&current);
        next.hide_prefix("mcp");
        next.sort_for_model();
        engine.set_registry(Arc::new(next));
    }));
    let weak = Arc::downgrade(engine);
    let reload: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
        if let Some(engine) = weak.upgrade() {
            engine.reload_runtime();
        }
    });
    live.set_reload_hook(reload.clone());
    crate::gateway::mcp_live::install_tools_refresher(data_dir, reload);
}
