use std::path::Path;
use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::{Value, json};

use super::super::client::{
    NativeClient, NativeClientId, NativeFailure, NativeLimits, NativeModel, NativeRequest,
    NativeSession, NativeStatus, boxed, integer_number,
};
use super::super::grok_home::profile;
use super::super::process::find_program;
use super::GrokOptions;
use super::model::{LEVELS, PERIODS, QUESTION_MS, failure};
use super::program::GrokProgram;
use super::start;
use crate::llm::stream::StreamError;
pub(super) async fn ask<T, F>(path: &Path, question: F) -> Result<T, StreamError>
where
    T: Send + 'static,
    F: FnOnce(Arc<GrokProgram>) -> BoxFuture<'static, Result<T, StreamError>>,
{
    let program = GrokProgram::new(path, Arc::new(|_| {}), Arc::new(|_| {}));
    let work_program = program.clone();
    let work = async move {
        work_program.sign_in().await?;
        question(work_program.clone()).await
    };
    let result = tokio::time::timeout(std::time::Duration::from_millis(QUESTION_MS), work).await;
    program.rpc.close();
    match result {
        Ok(result) => result,
        Err(_) => Err(failure(
            NativeFailure::Failed,
            "Grok did not answer in time.",
        )),
    }
}

pub(super) async fn status(options: &GrokOptions) -> NativeStatus {
    let path = options.program.clone().or_else(|| find_program("grok"));
    let Some(path) = path else {
        return NativeStatus::default();
    };
    let signed_in = ask(&path, |_| Box::pin(async { Ok::<bool, StreamError>(true) }))
        .await
        .unwrap_or(false);
    NativeStatus {
        installed: true,
        signed_in,
        version: None,
    }
}

pub(super) async fn limits(options: &GrokOptions) -> Result<NativeLimits, StreamError> {
    let path = options.program.clone().or_else(|| find_program("grok"));
    let Some(path) = path else {
        return Err(failure(NativeFailure::Missing, "Grok is not installed."));
    };
    ask(&path, |program| {
        Box::pin(async move { program.rpc.call("_x.ai/billing", json!({})).await })
    })
    .await
    .map(|result| {
        let plan = result
            .get("subscription_tier")
            .and_then(Value::as_str)
            .filter(|tier| !tier.is_empty())
            .map(str::to_owned);
        let config = result.get("config").cloned().unwrap_or(Value::Null);
        let used = config.get("creditUsagePercent").and_then(Value::as_f64);
        let period = config.get("currentPeriod").cloned().unwrap_or(Value::Null);
        let period_type = period.get("type").and_then(Value::as_str).unwrap_or("");
        let minutes = PERIODS
            .iter()
            .find(|(name, _)| *name == period_type)
            .map(|(_, minutes)| *minutes);
        let resets_at = period
            .get("end")
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
            .map(str::to_owned);
        let windows = match used {
            Some(used) => vec![kou_protocol::PlanWindow {
                minutes,
                name: None,
                used_percent: integer_number(used),
                resets_at,
            }],
            None => Vec::new(),
        };
        NativeLimits { plan, windows }
    })
}

pub(super) async fn models(options: &GrokOptions) -> Result<Vec<NativeModel>, StreamError> {
    let path = options.program.clone().or_else(|| find_program("grok"));
    let Some(path) = path else {
        return Ok(Vec::new());
    };
    ask(&path, |program| {
        Box::pin(async move {
            let opened = program
                .rpc
                .call(
                    "session/new",
                    json!({
                        "cwd": program.home.work,
                        "mcpServers": [],
                        "_meta": { "agentProfile": profile() }
                    }),
                )
                .await?;
            if let Some(session_id) = opened.get("sessionId").and_then(Value::as_str) {
                program.home.remove(session_id);
            }
            Ok(opened)
        })
    })
    .await
    .map(|opened| {
        opened
            .get("models")
            .and_then(|models| models.get("availableModels"))
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .map(|model| {
                        let id = model
                            .get("modelId")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_owned();
                        let meta = model.get("_meta").cloned().unwrap_or(Value::Null);
                        let reasoning_levels = LEVELS
                            .iter()
                            .filter(|level| {
                                meta.get("reasoningEfforts")
                                    .and_then(Value::as_array)
                                    .is_some_and(|efforts| {
                                        efforts.iter().any(|effort| {
                                            effort.get("id").and_then(Value::as_str)
                                                == Some(**level)
                                        })
                                    })
                            })
                            .map(|level| (*level).to_owned())
                            .collect();
                        let context = meta
                            .get("totalContextTokens")
                            .and_then(Value::as_f64)
                            .filter(|value| *value >= 0.0)
                            .map(|value| value as u64);
                        NativeModel {
                            id,
                            context,
                            images: Some(true),
                            reasoning_levels,
                        }
                    })
                    .collect()
            })
            .unwrap_or_default()
    })
}

pub struct GrokClient {
    options: GrokOptions,
}

impl GrokClient {
    pub fn new(options: GrokOptions) -> Self {
        GrokClient { options }
    }
}

impl NativeClient for GrokClient {
    fn id(&self) -> NativeClientId {
        NativeClientId::Grok
    }

    fn label(&self) -> &str {
        NativeClientId::Grok.label()
    }

    fn start(&self, request: NativeRequest) -> Arc<dyn NativeSession> {
        start(request, self.options.clone())
    }

    fn status(&self) -> BoxFuture<'_, NativeStatus> {
        boxed(status(&self.options))
    }

    fn models(&self) -> BoxFuture<'_, Result<Vec<NativeModel>, StreamError>> {
        boxed(models(&self.options))
    }

    fn limits(&self) -> BoxFuture<'_, Result<NativeLimits, StreamError>> {
        boxed(limits(&self.options))
    }
}

pub fn grok_client() -> Arc<dyn NativeClient> {
    Arc::new(GrokClient::new(GrokOptions::default()))
}
