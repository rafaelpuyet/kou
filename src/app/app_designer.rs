//! Designer wiring: turns widget and approval briefs into accepted output through the
//! installation's own model profile (primary then fallback, clean context, no tools).
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use futures_util::future::BoxFuture;
use kou_protocol::ApprovalCard;

use crate::app::models::ModelsSubsystem;
use crate::gateway::push::approvals::{ApprovalBrief, ApprovalDesigner};
use crate::llm::catalog::ProviderCatalog;
use crate::llm::loop_runner::{TurnContext, TurnEvent, run_turn_with_tokens};

use crate::llm::messages::ChatMessage;
use crate::llm::providers::resolve;
use crate::llm::stream::Transport;
use crate::tools::base_ui::WidgetDesigner;
use crate::tools::{Policy, PolicyOptions};
use crate::view::designer::{
    ApprovalBrief as ViewApprovalBrief, AskDesigner, Designer, create_designer,
};

use super::EnvLookup;
use super::review::session_profile;
use super::turn::{ChosenModel, select_model};
use crate::tools::with_usage_origin;
use crate::usage::UsageOrigin;

const MAX_OUTPUT_TOKENS: u32 = 32_000;

/// Model-backed answerer shared by widgets and approval cards.
pub struct ModelDesigner<T: Transport> {
    pub transport: T,
    pub catalog: ProviderCatalog,
    pub models: Arc<ModelsSubsystem>,
    pub default_profile: String,
    pub env: EnvLookup,
}

impl<T: Transport> ModelDesigner<T> {
    pub fn new(
        transport: T,
        catalog: ProviderCatalog,
        models: Arc<ModelsSubsystem>,
        default_profile: impl Into<String>,
        env: EnvLookup,
    ) -> Self {
        ModelDesigner {
            transport,
            catalog,
            models,
            default_profile: default_profile.into(),
            env,
        }
    }

    async fn ask_with<R>(
        &self,
        system: &str,
        content: &str,
        accept: &(dyn Fn(&str) -> Option<R> + Send + Sync),
    ) -> Option<R> {
        let chat = crate::tools::current_run_scope().and_then(|scope| scope.chat_session_id);
        let profile = chat
            .as_deref()
            .and_then(|chat| session_profile(self.models.data_dir(), chat));
        let chosen = select_model(
            &self.models.model_profiles(),
            &self.default_profile,
            profile.as_deref(),
        );
        if chosen.model_error.is_some() {
            return None;
        }
        self.models
            .health
            .run(
                &chosen.profile,
                self.ask_models(&chosen, system, content, accept),
                chat.as_deref().unwrap_or_default(),
            )
            .await
            .ok()
    }

    async fn ask_models<R>(
        &self,
        chosen: &ChosenModel,
        system: &str,
        content: &str,
        accept: &(dyn Fn(&str) -> Option<R> + Send + Sync),
    ) -> Result<R, String> {
        let policy = Policy::new(PolicyOptions::default());
        let env = self.env.as_ref();
        let mut candidates = vec![chosen.model.clone()];
        if !chosen.fallback.is_empty() && chosen.fallback != chosen.model {
            candidates.push(chosen.fallback.clone());
        }
        let mut last_error = "the designer gave no usable answer".to_owned();
        for model in candidates {
            let Ok(provider) = resolve(&model, &self.catalog, |name| env(name), None) else {
                continue;
            };
            let context = TurnContext {
                transport: &self.transport,
                provider: &provider,
                registry: None,
                policy: &policy,
                approver: None,
                max_iterations: 1,
                context_window: None,
                journal: None,
            };
            let mut on_event = |_: &TurnEvent| {};
            let run = run_turn_with_tokens(
                context,
                Some(system),
                vec![ChatMessage::user(content)],
                Some("none"),
                MAX_OUTPUT_TOKENS,
                &mut on_event,
            );
            match with_usage_origin(UsageOrigin::System, run).await {
                Ok(outcome) => {
                    if let Some(accepted) = accept(&outcome.final_text) {
                        return Ok(accepted);
                    }
                }
                Err(error) => last_error = error.error.message,
            }
        }
        Err(last_error)
    }
}

impl<T: Transport + Send + Sync + 'static> AskDesigner for ModelDesigner<T> {
    fn approval<'a>(
        &'a self,
        system: &'a str,
        content: &'a str,
        accept: &'a (dyn Fn(&str) -> Option<ApprovalCard> + Send + Sync),
    ) -> Pin<Box<dyn Future<Output = Option<ApprovalCard>> + Send + 'a>> {
        Box::pin(async move { self.ask_with(system, content, accept).await })
    }

    fn widget<'a>(
        &'a self,
        system: &'a str,
        content: &'a str,
        accept: &'a (dyn Fn(&str) -> Option<String> + Send + Sync),
    ) -> Pin<Box<dyn Future<Output = Option<String>> + Send + 'a>> {
        Box::pin(async move { self.ask_with(system, content, accept).await })
    }
}

/// Builds the designer used by widget tools, routines and approval cards.
pub fn model_designer<T: Transport + Send + Sync + 'static>(
    transport: T,
    catalog: ProviderCatalog,
    models: Arc<ModelsSubsystem>,
    default_profile: impl Into<String>,
    env: EnvLookup,
) -> Designer {
    let asker = Arc::new(ModelDesigner::new(
        transport,
        catalog,
        models,
        default_profile,
        env,
    ));
    create_designer(asker)
}

/// Adapter exposing the designer as the widget tool's injection point.
pub struct WidgetDesignerAdapter {
    designer: Designer,
}

impl WidgetDesignerAdapter {
    pub fn new(designer: Designer) -> Self {
        WidgetDesignerAdapter { designer }
    }
}

impl WidgetDesigner for WidgetDesignerAdapter {
    fn widget<'a>(
        &'a self,
        title: &'a str,
        brief: &'a str,
    ) -> BoxFuture<'a, Result<Option<String>, String>> {
        Box::pin(async move { Ok(self.designer.widget(title, brief).await) })
    }
}

/// Adapter exposing the designer as the gateway's approval card designer.
pub struct ApprovalDesignerAdapter {
    designer: Designer,
}

impl ApprovalDesignerAdapter {
    pub fn new(designer: Designer) -> Self {
        ApprovalDesignerAdapter { designer }
    }
}

impl ApprovalDesigner for ApprovalDesignerAdapter {
    fn approval<'a>(
        &'a self,
        brief: ApprovalBrief,
    ) -> Pin<Box<dyn Future<Output = Option<ApprovalCard>> + Send + 'a>> {
        let converted = ViewApprovalBrief {
            tool: brief.tool,
            name: brief.name,
            description: brief.description,
            args: brief.args,
            request: brief.request,
        };
        Box::pin(async move { self.designer.approval(converted).await })
    }
}
