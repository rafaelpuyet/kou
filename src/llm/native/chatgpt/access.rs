use std::path::Path;
use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::{Value, json};

use super::super::chatgpt_rpc::{CLIENT, ChatgptRpc, failure};
use super::super::client::{
    NativeClient, NativeClientId, NativeFailure, NativeLimits, NativeModel, NativeRequest,
    NativeSession, NativeStatus, boxed, integer_number,
};
use super::super::process::find_program;
use super::ChatgptOptions;
use super::model::supported;
use super::start;
use crate::llm::provider_main::MODEL_REASONING_LEVELS;
use crate::llm::stream::StreamError;

const QUESTION_MS: u64 = 20_000;
pub(super) async fn ask<T, F>(
    program: &Path,
    options: &ChatgptOptions,
    question: F,
) -> Result<T, StreamError>
where
    F: FnOnce(Arc<ChatgptRpc>, String) -> BoxFuture<'static, Result<T, StreamError>>,
{
    let rpc = ChatgptRpc::new(
        program,
        options.home.as_deref(),
        &options.overrides,
        Arc::new(|_| {}),
        Arc::new(|_| {}),
    );
    let closer = rpc.clone();
    let work = async move {
        let version = rpc.open().await?;
        question(rpc, version).await
    };
    let result = tokio::time::timeout(std::time::Duration::from_millis(QUESTION_MS), work).await;
    closer.close();
    match result {
        Ok(result) => result,
        Err(_) => Err(failure(
            NativeFailure::Failed,
            "ChatGPT's client did not answer in time.",
        )),
    }
}

fn windows_of(value: &Value) -> Vec<kou_protocol::PlanWindow> {
    let mut out = Vec::new();
    let limit_name = value
        .get("limitName")
        .and_then(Value::as_str)
        .filter(|name| !name.is_empty())
        .map(str::to_owned);
    for key in ["primary", "secondary"] {
        let Some(window) = value.get(key).filter(|window| window.is_object()) else {
            continue;
        };
        let Some(used) = window.get("usedPercent").and_then(Value::as_f64) else {
            continue;
        };
        let minutes = window
            .get("windowDurationMins")
            .and_then(Value::as_f64)
            .filter(|value| *value >= 0.0)
            .map(|value| value as u64);
        let resets_at = window
            .get("resetsAt")
            .and_then(Value::as_i64)
            .map(|seconds| {
                chrono::DateTime::from_timestamp(seconds, 0)
                    .unwrap_or_default()
                    .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
            });
        out.push(kou_protocol::PlanWindow {
            minutes,
            name: limit_name.clone(),
            used_percent: integer_number(used),
            resets_at,
        });
    }
    out
}

pub(super) async fn limits(options: &ChatgptOptions) -> Result<NativeLimits, StreamError> {
    let program = options.program.clone().or_else(|| find_program("codex"));
    let Some(program) = program else {
        return Err(failure(
            NativeFailure::Missing,
            "ChatGPT's client is not installed.",
        ));
    };
    let result = ask(&program, options, |rpc, _| {
        Box::pin(async move { rpc.call("account/rateLimits/read", json!({})).await })
    })
    .await?;
    let rate_limits = result.get("rateLimits").cloned().unwrap_or(Value::Null);
    let plan = rate_limits
        .get("planType")
        .and_then(Value::as_str)
        .filter(|plan| !plan.is_empty())
        .map(str::to_owned);
    let groups: Vec<Value> = match result.get("rateLimitsByLimitId") {
        Some(Value::Object(map)) => map.values().cloned().collect(),
        _ => vec![rate_limits],
    };
    let windows = groups.iter().flat_map(windows_of).collect();
    Ok(NativeLimits { plan, windows })
}

pub(super) async fn models(options: &ChatgptOptions) -> Result<Vec<NativeModel>, StreamError> {
    let program = options.program.clone().or_else(|| find_program("codex"));
    let Some(program) = program else {
        return Ok(Vec::new());
    };
    ask(&program, options, |rpc, _| {
        Box::pin(async move {
            let mut found: Vec<Value> = Vec::new();
            let mut cursor = Value::Null;
            loop {
                let page = rpc.call("model/list", json!({ "cursor": cursor })).await?;
                if let Some(data) = page.get("data").and_then(Value::as_array) {
                    found.extend(data.iter().cloned());
                }
                let next = page.get("nextCursor").cloned().unwrap_or(Value::Null);
                if next.is_null() {
                    break;
                }
                cursor = next;
            }
            let models = found
                .into_iter()
                .filter(|model| model.get("hidden").and_then(Value::as_bool) != Some(true))
                .map(|model| {
                    let id = model
                        .get("model")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned();
                    let images = model
                        .get("inputModalities")
                        .and_then(Value::as_array)
                        .is_some_and(|items| {
                            items.iter().any(|item| item.as_str() == Some("image"))
                        });
                    let levels: Vec<String> = model
                        .get("supportedReasoningEfforts")
                        .and_then(Value::as_array)
                        .map(|items| {
                            items
                                .iter()
                                .filter_map(|item| {
                                    item.get("reasoningEffort").and_then(Value::as_str)
                                })
                                .filter(|level| MODEL_REASONING_LEVELS.contains(level))
                                .map(str::to_owned)
                                .collect()
                        })
                        .unwrap_or_default();
                    NativeModel {
                        id,
                        context: None,
                        images: Some(images),
                        reasoning_levels: levels,
                    }
                })
                .collect();
            Ok(models)
        })
    })
    .await
}

pub(super) async fn status(options: &ChatgptOptions) -> NativeStatus {
    let program = options.program.clone().or_else(|| find_program("codex"));
    let Some(program) = program else {
        return NativeStatus::default();
    };
    let result = ask(&program, options, |rpc, version| {
        Box::pin(async move {
            let response = rpc
                .call("account/read", json!({ "refreshToken": false }))
                .await?;
            let kind = response
                .get("account")
                .and_then(|account| account.get("type"))
                .and_then(Value::as_str)
                .unwrap_or("");
            Ok(NativeStatus {
                installed: true,
                signed_in: supported(&version) && kind == "chatgpt",
                version: Some(version),
            })
        })
    })
    .await;
    match result {
        Ok(status) => status,
        Err(_) => NativeStatus {
            installed: true,
            signed_in: false,
            version: None,
        },
    }
}

pub struct ChatgptClient {
    options: ChatgptOptions,
}

impl ChatgptClient {
    pub fn new(options: ChatgptOptions) -> Self {
        ChatgptClient { options }
    }
}

impl NativeClient for ChatgptClient {
    fn id(&self) -> NativeClientId {
        CLIENT
    }

    fn label(&self) -> &str {
        CLIENT.label()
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

pub fn chatgpt_client() -> Arc<dyn NativeClient> {
    Arc::new(ChatgptClient::new(ChatgptOptions::default()))
}
