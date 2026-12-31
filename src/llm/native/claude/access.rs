use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::{Value, json};

use super::super::client::{
    NativeClient, NativeClientId, NativeFailure, NativeLimits, NativeModel, NativeRequest,
    NativeSession, NativeStatus, boxed, integer_number, native_error,
};
use super::super::process::{ProgramOptions, find_program, private_folder, run_once};
use super::{ClaudeOptions, LEVELS, MODELS, STATUS_TIMEOUT_MS, client_env, start};
use crate::llm::stream::StreamError;

async fn ask(
    program: &Path,
    args: Vec<String>,
    options: &ClaudeOptions,
    question: &str,
) -> Option<String> {
    let opts = ProgramOptions {
        cwd: private_folder(NativeClientId::Claude),
        env: client_env(options, BTreeMap::new()),
    };
    run_once(program, &args, &opts, Some(question), STATUS_TIMEOUT_MS).await
}

async fn status(options: &ClaudeOptions) -> NativeStatus {
    let program = options.program.clone().or_else(|| find_program("claude"));
    let Some(program) = program else {
        return NativeStatus::default();
    };
    let version_args = vec!["--version".to_owned()];
    let auth_args = vec!["auth".to_owned(), "status".to_owned()];
    let (version, account) = tokio::join!(
        ask(&program, version_args, options, ""),
        ask(&program, auth_args, options, "")
    );
    let pattern = regex::Regex::new(r"\d+\.\d+\.\d+").expect("version regex");
    let found = version
        .as_deref()
        .and_then(|text| pattern.find(text))
        .map(|found| found.as_str().to_owned());
    let parsed: Value =
        serde_json::from_str(account.as_deref().unwrap_or("{}")).unwrap_or_else(|_| json!({}));
    let signed_in = parsed.get("loggedIn").and_then(Value::as_bool) == Some(true)
        && parsed.get("authMethod").and_then(Value::as_str) == Some("claude.ai");
    NativeStatus {
        installed: version.is_some(),
        signed_in,
        version: found,
    }
}

async fn limits(options: &ClaudeOptions) -> Result<NativeLimits, StreamError> {
    let program = options.program.clone().or_else(|| find_program("claude"));
    let out = match program {
        Some(program) => {
            ask(
                &program,
                vec![
                    "-p",
                    "--input-format",
                    "stream-json",
                    "--output-format",
                    "stream-json",
                    "--verbose",
                    "--no-session-persistence",
                    "--setting-sources",
                    "",
                    "--strict-mcp-config",
                    "--tools",
                    "",
                ]
                .into_iter()
                .map(str::to_owned)
                .collect(),
                options,
                &format!(
                    "{}\n",
                    json!({
                        "type": "control_request",
                        "request_id": "limits",
                        "request": { "subtype": "get_usage", "skip_behaviors": true }
                    })
                ),
            )
            .await
        }
        None => None,
    };
    let line = out.as_deref().and_then(|text| {
        text.lines()
            .find(|line| line.contains("\"control_response\""))
    });
    let parsed: Value = serde_json::from_str(line.unwrap_or("{}")).unwrap_or_else(|_| json!({}));
    let said = parsed
        .get("response")
        .and_then(|response| response.get("response"))
        .and_then(Value::as_object);
    let rates = said
        .and_then(|said| said.get("rate_limits"))
        .and_then(Value::as_object);
    let Some(rates) = rates else {
        return Err(native_error(
            NativeClientId::Claude,
            NativeFailure::Failed,
            "Claude Code did not say how much of the plan is left.",
        ));
    };
    let plan = said
        .and_then(|said| said.get("subscription_type"))
        .and_then(Value::as_str)
        .filter(|plan| !plan.is_empty())
        .map(str::to_owned);
    let windows_spec: [(&str, u64, Option<&str>); 4] = [
        ("five_hour", 300, None),
        ("seven_day", 10_080, None),
        ("seven_day_opus", 10_080, Some("Opus")),
        ("seven_day_sonnet", 10_080, Some("Sonnet")),
    ];
    let mut windows = Vec::new();
    for (key, minutes, name) in windows_spec {
        let Some(entry) = rates.get(key).and_then(Value::as_object) else {
            continue;
        };
        let Some(utilization) = entry.get("utilization").and_then(Value::as_f64) else {
            continue;
        };
        let resets_at = entry
            .get("resets_at")
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
            .map(str::to_owned);
        windows.push(kou_protocol::PlanWindow {
            minutes: Some(minutes),
            name: name.map(str::to_owned),
            used_percent: integer_number(utilization),
            resets_at,
        });
    }
    Ok(NativeLimits { plan, windows })
}

pub struct ClaudeClient {
    options: ClaudeOptions,
}

impl ClaudeClient {
    pub fn new(options: ClaudeOptions) -> Self {
        ClaudeClient { options }
    }
}

impl NativeClient for ClaudeClient {
    fn id(&self) -> NativeClientId {
        NativeClientId::Claude
    }

    fn label(&self) -> &str {
        NativeClientId::Claude.label()
    }

    fn start(&self, request: NativeRequest) -> Arc<dyn NativeSession> {
        start(request, self.options.clone())
    }

    fn status(&self) -> BoxFuture<'_, NativeStatus> {
        boxed(status(&self.options))
    }

    fn models(&self) -> BoxFuture<'_, Result<Vec<NativeModel>, StreamError>> {
        let models = MODELS
            .into_iter()
            .map(|id| NativeModel {
                id: id.to_owned(),
                context: Some(1_000_000),
                images: Some(true),
                reasoning_levels: LEVELS.iter().map(|level| (*level).to_owned()).collect(),
            })
            .collect();
        boxed(async move { Ok(models) })
    }

    fn limits(&self) -> BoxFuture<'_, Result<NativeLimits, StreamError>> {
        boxed(limits(&self.options))
    }
}

pub fn claude_client() -> Arc<dyn NativeClient> {
    Arc::new(ClaudeClient::new(ClaudeOptions::default()))
}
