use crate::config::Config;
use crate::llm::messages::{ChatMessage, sanitize_value};
use serde_json::Value;
use std::path::Path;
use std::sync::Arc;
/// Builds a complete turn engine over any transport with the process environment.
pub fn full_engine<T: Transport + Clone + 'static>(
    config: &Config,
    cwd: &Path,
    data_dir: &Path,
    transport: T,
    review_hook: Option<Arc<dyn crate::app::ReviewHook>>,
) -> Result<TurnEngine<T>, crate::app::RuntimeError> {
    let env: crate::app::EnvLookup = Arc::new(|name| std::env::var(name).ok());
    full_engine_with_env(config, cwd, data_dir, transport, env, review_hook)
}

pub fn full_engine_with_env<T: Transport + Clone + 'static>(
    config: &Config,
    cwd: &Path,
    data_dir: &Path,
    transport: T,
    env: crate::app::EnvLookup,
    review_hook: Option<Arc<dyn crate::app::ReviewHook>>,
) -> Result<TurnEngine<T>, crate::app::RuntimeError> {
    let runner =
        crate::app::full_runner_with_env(config, cwd, data_dir, transport, env, review_hook)?;
    Ok(TurnEngine::from_runner(runner, data_dir.to_path_buf())
        .configure_prompt(config, cwd, data_dir))
}

/// Builds a full engine over the real HTTP transport.
pub fn config_full_engine(
    config: &Config,
    cwd: &Path,
    data_dir: &Path,
) -> Result<TurnEngine<crate::llm::stream::HttpTransport>, crate::app::RuntimeError> {
    let runner = crate::app::LiveTurnRunner::from_config_full(config, cwd, data_dir)?;
    Ok(TurnEngine::from_runner(runner, data_dir.to_path_buf())
        .configure_prompt(config, cwd, data_dir))
}

pub(crate) fn messages_to_values(messages: &[ChatMessage]) -> Vec<Value> {
    messages
        .iter()
        .map(|message| sanitize_value(&crate::llm::stored::stored_value(message)))
        .collect()
}
use kou_protocol::TurnErrorCode;
use serde_json::json;
use std::future::Future;
use std::pin::Pin;

use super::super::context::TurnCancellation;
use super::super::engine::TurnEngine;
use crate::gateway::turn::{TurnRequest, TurnRunner};
use crate::llm::providers::{ProviderError, ResolvedProvider, resolve};
use crate::llm::stream::{StreamError, Transport};

impl<T: Transport> TurnEngine<T> {
    pub(crate) fn resolve_provider(&self, model: &str) -> Result<ResolvedProvider, StreamError> {
        let env = self.env.as_ref();
        resolve(model, &self.catalog, |name| env(name), None).map_err(|error| {
            let message = error.to_string();
            let code = match &error {
                ProviderError::MissingCredential(_)
                | ProviderError::CredentialUnavailable(_, _)
                | ProviderError::CredentialBound(_) => TurnErrorCode::Auth,
                ProviderError::NoModel
                | ProviderError::InvalidEndpoint(_)
                | ProviderError::UnknownDialect(_)
                | ProviderError::UnsupportedApi { .. } => TurnErrorCode::Model,
            };
            StreamError::fatal(code, message)
        })
    }

    pub(crate) fn tools_estimate(&self) -> Value {
        let mut map = serde_json::Map::new();
        for definition in self.tool_definitions() {
            map.insert(
                definition.function.name.clone(),
                json!({
                    "description": definition.function.description,
                    "inputSchema": definition.function.parameters,
                }),
            );
        }
        Value::Object(map)
    }
}

impl<T: Transport + Send + Sync> TurnRunner for TurnEngine<T> {
    fn run<'a>(&'a self, turn: TurnRequest) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        self.run_with_cancel(turn, TurnCancellation::new())
    }

    fn run_with_cancel<'a>(
        &'a self,
        turn: TurnRequest,
        cancel: TurnCancellation,
    ) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        Box::pin(async move {
            let _ = self.run_reporting(turn, cancel).await;
        })
    }

    fn run_reporting<'a>(
        &'a self,
        mut turn: TurnRequest,
        cancel: TurnCancellation,
    ) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + 'a>> {
        Box::pin(async move {
            let resume = turn.resume.take();
            self.run_turn(turn, cancel, resume)
                .await
                .map(|_| ())
                .map_err(|failure| failure.message)
        })
    }

    fn reload(&self) {
        self.reload_runtime();
    }
}
