//! Antigravity's discovery, plan status, limits and models: no model is called.
use std::path::PathBuf;
use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::Value;

use super::antigravity::{AntigravityProgram, LEVELS, Opened, environment, start};
use super::client::{
    NativeClient, NativeClientId, NativeFailure, NativeLimits, NativeModel, NativeRequest,
    NativeSession, NativeStatus, boxed, integer_number, native_error,
};
use super::process::{ProgramOptions, find_program, private_folder, run_once};
use crate::llm::stream::StreamError;

const QUESTION_MS: u64 = 20_000;

fn failure(kind: NativeFailure, message: &str) -> StreamError {
    native_error(NativeClientId::Antigravity, kind, message)
}

async fn ask(path: &std::path::Path) -> Result<Opened, StreamError> {
    let program = AntigravityProgram::new(path, "", None, &[], Arc::new(|_| {}), Arc::new(|_| {}));
    let opened = tokio::time::timeout(
        std::time::Duration::from_millis(QUESTION_MS),
        program.open(),
    )
    .await;
    program.rpc.close();
    match opened {
        Ok(result) => result,
        Err(_) => Err(failure(
            NativeFailure::Failed,
            "Antigravity did not answer in time.",
        )),
    }
}

fn models_of(ids: &[String]) -> Vec<NativeModel> {
    let pattern = regex::Regex::new(r"-(low|medium|high|xhigh)$").expect("level regex");
    let mut found: Vec<(String, Vec<String>)> = Vec::new();
    for id in ids {
        let level = pattern
            .captures(id)
            .and_then(|captures| captures.get(1))
            .map(|capture| capture.as_str().to_owned());
        let base = match &level {
            Some(level) => id[..id.len() - level.len() - 1].to_owned(),
            None => id.clone(),
        };
        match found.iter_mut().find(|(existing, _)| existing == &base) {
            Some((_, levels)) => {
                if let Some(level) = level {
                    levels.push(level);
                }
            }
            None => {
                let levels = level.into_iter().collect();
                found.push((base, levels));
            }
        }
    }
    found
        .into_iter()
        .map(|(id, levels)| NativeModel {
            context: id.starts_with("gemini-").then_some(1_048_576),
            images: Some(true),
            reasoning_levels: LEVELS
                .iter()
                .filter(|level| levels.iter().any(|found| found == *level))
                .map(|level| (*level).to_owned())
                .collect(),
            id,
        })
        .collect()
}

async fn limits(path: &std::path::Path) -> Result<NativeLimits, StreamError> {
    let args: Vec<String> = ["usage", "--output-format", "json"]
        .into_iter()
        .map(str::to_owned)
        .collect();
    let output = run_once(
        path,
        &args,
        &ProgramOptions {
            env: environment(),
            cwd: private_folder(NativeClientId::Antigravity),
        },
        None,
        QUESTION_MS,
    )
    .await;
    let fail = || {
        failure(
            NativeFailure::Failed,
            "Antigravity did not say how much of the plan is left.",
        )
    };
    let parsed: Value =
        serde_json::from_str(output.as_deref().unwrap_or("")).map_err(|_| fail())?;
    let Some(groups) = parsed
        .get("command")
        .and_then(|command| command.get("data"))
        .and_then(|data| data.get("groups"))
        .and_then(Value::as_array)
    else {
        return Err(fail());
    };
    let many = groups.len() > 1;
    let mut windows = Vec::new();
    for group in groups {
        let group_name = group.get("name").and_then(Value::as_str);
        let Some(buckets) = group.get("buckets").and_then(Value::as_array) else {
            continue;
        };
        for bucket in buckets {
            let Some(left) = bucket.get("remaining_fraction").and_then(Value::as_f64) else {
                continue;
            };
            let window = bucket.get("window").and_then(Value::as_str).unwrap_or("");
            let minutes = match window {
                "5h" | "five_hour" => Some(300),
                "daily" => Some(1_440),
                "weekly" => Some(10_080),
                "monthly" => Some(43_200),
                _ => None,
            };
            let resets_at = bucket
                .get("reset_time")
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
                .map(str::to_owned);
            windows.push(kou_protocol::PlanWindow {
                minutes,
                name: if many {
                    group_name.map(str::to_owned)
                } else {
                    None
                },
                used_percent: integer_number(((1.0 - left) * 100.0).round()),
                resets_at,
            });
        }
    }
    Ok(NativeLimits {
        plan: None,
        windows,
    })
}

pub struct AntigravityClient {
    program: Option<PathBuf>,
}

impl AntigravityClient {
    pub fn new(program: Option<PathBuf>) -> Self {
        AntigravityClient { program }
    }

    fn path(&self) -> Option<PathBuf> {
        self.program.clone().or_else(|| find_program("agy"))
    }
}

impl NativeClient for AntigravityClient {
    fn id(&self) -> NativeClientId {
        NativeClientId::Antigravity
    }

    fn label(&self) -> &str {
        NativeClientId::Antigravity.label()
    }

    fn start(&self, request: NativeRequest) -> Arc<dyn NativeSession> {
        start(request, self.path())
    }

    fn status(&self) -> BoxFuture<'_, NativeStatus> {
        boxed(async move {
            let Some(path) = self.path() else {
                return NativeStatus::default();
            };
            match ask(&path).await {
                Ok(opened) => NativeStatus {
                    installed: true,
                    signed_in: opened.plan,
                    version: None,
                },
                Err(_) => NativeStatus {
                    installed: true,
                    signed_in: false,
                    version: None,
                },
            }
        })
    }

    fn models(&self) -> BoxFuture<'_, Result<Vec<NativeModel>, StreamError>> {
        boxed(async move {
            let Some(path) = self.path() else {
                return Ok(Vec::new());
            };
            Ok(models_of(&ask(&path).await?.models))
        })
    }

    fn limits(&self) -> BoxFuture<'_, Result<NativeLimits, StreamError>> {
        boxed(async move {
            let Some(path) = self.path() else {
                return Err(failure(
                    NativeFailure::Missing,
                    "Antigravity is not installed.",
                ));
            };
            limits(&path).await
        })
    }
}

pub fn antigravity_client() -> Arc<dyn NativeClient> {
    Arc::new(AntigravityClient::new(None))
}
