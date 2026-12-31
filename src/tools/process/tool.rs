use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::{Value, json};

use crate::tools::registry::{Tool, ToolError, ToolOutput};

use super::registry::ProcessRegistry;

pub const PROCESS_DESCRIPTION: &str = "Manages background processes started with bash(background=true). Actions: list (all), poll (status + new output), log (paged full output), wait (block until exit or timeout), kill, write/submit (stdin; submit appends Enter), close (EOF). session_id accepts any unique prefix.";

pub struct ProcessManageTool {
    processes: Arc<ProcessRegistry>,
}

impl ProcessManageTool {
    pub fn new(processes: Arc<ProcessRegistry>) -> Self {
        ProcessManageTool { processes }
    }
}

fn opt_string(args: &Value, key: &str) -> Result<Option<String>, String> {
    match args.get(key) {
        None => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(format!("{key} must be a string")),
    }
}

fn opt_int(
    args: &Value,
    key: &str,
    min: i64,
    max: i64,
    error: &str,
) -> Result<Option<i64>, String> {
    match args.get(key) {
        None => Ok(None),
        Some(Value::Number(number)) => match number.as_i64() {
            Some(value) if value >= min && value <= max => Ok(Some(value)),
            _ => Err(error.to_owned()),
        },
        Some(_) => Err(error.to_owned()),
    }
}

struct ParsedInput {
    action: String,
    session_id: String,
    data: Option<String>,
    timeout: i64,
    offset: Option<usize>,
    limit: Option<usize>,
}

fn parse_args(args: &Value) -> Result<ParsedInput, String> {
    let action = match args.get("action") {
        Some(Value::String(value)) => match value.as_str() {
            "list" | "poll" | "log" | "wait" | "kill" | "write" | "submit" | "close" => {
                value.clone()
            }
            _ => {
                return Err(
                    "action must be one of list, poll, log, wait, kill, write, submit, close"
                        .to_owned(),
                );
            }
        },
        _ => return Err("action is required".to_owned()),
    };
    let session_id = opt_string(args, "session_id")?.unwrap_or_default();
    let raw_data = opt_string(args, "data")?;
    let data = if action == "write" || action == "submit" {
        Some(raw_data.unwrap_or_default())
    } else {
        None
    };
    let timeout = opt_int(
        args,
        "timeout",
        1,
        600,
        "timeout must be an integer between 1 and 600",
    )?
    .unwrap_or(30);
    let offset = opt_int(
        args,
        "offset",
        0,
        i64::MAX,
        "offset must be a non-negative integer",
    )?
    .map(|value| value as usize);
    let limit = opt_int(
        args,
        "limit",
        1,
        5000,
        "limit must be an integer between 1 and 5000",
    )?
    .map(|value| value as usize);
    Ok(ParsedInput {
        action,
        session_id: session_id.trim().to_owned(),
        data,
        timeout,
        offset,
        limit,
    })
}

impl Tool for ProcessManageTool {
    fn name(&self) -> &str {
        "process_manage"
    }

    fn description(&self) -> String {
        PROCESS_DESCRIPTION.to_owned()
    }

    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["list", "poll", "log", "wait", "kill", "write", "submit", "close"]
                },
                "session_id": {"type": "string", "description": "Process id (or unique prefix); required except for 'list'"},
                "data": {"type": "string", "description": "stdin text for write/submit"},
                "timeout": {"type": "integer", "exclusiveMinimum": 0, "maximum": 600, "description": "Max seconds for 'wait'"},
                "offset": {"type": "integer", "minimum": 0, "maximum": 9007199254740991i64, "description": "Log line offset"},
                "limit": {"type": "integer", "exclusiveMinimum": 0, "maximum": 5000, "description": "Max log lines"}
            },
            "required": ["action"]
        })
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let input = parse_args(&args).map_err(ToolError::Failed)?;
            let target = if input.session_id.is_empty() || input.action == "list" {
                None
            } else {
                Some(
                    self.processes
                        .target(&input.session_id)
                        .map_err(ToolError::Failed)?,
                )
            };
            let id = target.map(|target| target.session_id).unwrap_or_default();
            let need_id = || -> Result<String, String> {
                if id.is_empty() {
                    Err(format!(
                        "process_manage: '{}' requires session_id",
                        input.action
                    ))
                } else {
                    Ok(id.clone())
                }
            };
            let value = match input.action.as_str() {
                "list" => json!({
                    "action": "list",
                    "processes": self.processes.list().iter().map(|info| info.to_json()).collect::<Vec<_>>()
                }),
                "poll" => {
                    let id = need_id().map_err(ToolError::Failed)?;
                    let result = self.processes.poll(&id).map_err(ToolError::Failed)?;
                    json!({"action": "poll", "info": result.info.to_json(), "output": result.output})
                }
                "log" => {
                    let id = need_id().map_err(ToolError::Failed)?;
                    let result = self
                        .processes
                        .log(&id, input.offset, input.limit)
                        .map_err(ToolError::Failed)?;
                    json!({
                        "action": "log",
                        "lines": result.lines,
                        "total": result.total,
                        "info": result.info.to_json()
                    })
                }
                "wait" => {
                    let id = need_id().map_err(ToolError::Failed)?;
                    let result = self
                        .processes
                        .wait(&id, input.timeout as f64)
                        .await
                        .map_err(ToolError::Failed)?;
                    json!({
                        "action": "wait",
                        "info": result.info.to_json(),
                        "output": result.output,
                        "timed_out": result.timed_out
                    })
                }
                "kill" => {
                    let id = need_id().map_err(ToolError::Failed)?;
                    let info = self.processes.kill(&id).await.map_err(ToolError::Failed)?;
                    json!({"action": "kill", "info": info.to_json()})
                }
                "write" => {
                    let id = need_id().map_err(ToolError::Failed)?;
                    let info = self
                        .processes
                        .write(&id, input.data.as_deref().unwrap_or(""))
                        .map_err(ToolError::Failed)?;
                    json!({"action": "write", "info": info.to_json()})
                }
                "submit" => {
                    let id = need_id().map_err(ToolError::Failed)?;
                    let info = self
                        .processes
                        .submit(&id, input.data.as_deref().unwrap_or(""))
                        .map_err(ToolError::Failed)?;
                    json!({"action": "submit", "info": info.to_json()})
                }
                "close" => {
                    let id = need_id().map_err(ToolError::Failed)?;
                    let info = self.processes.close(&id).map_err(ToolError::Failed)?;
                    json!({"action": "close", "info": info.to_json()})
                }
                other => {
                    return Err(ToolError::Failed(format!("unknown action: {other}")));
                }
            };
            serde_json::to_string(&value)
                .map(ToolOutput::text)
                .map_err(|error| ToolError::Failed(error.to_string()))
        })
    }
}
