//! Input schema and injectable dependencies for the routine tool.
use std::path::PathBuf;
use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::{Value, json};

use super::jobs_types::{RoutineSkillConfigReader, RoutineSkillResolver};
use super::model::{RoutineJob, RoutineNotifications};
use super::runner_types::{RoutineExecuteFn, RoutineModelErrorFn, RoutineNowFn, RoutineRunnerDeps};
use super::sessions::SharedReport;
use crate::tools::policy::Policy;

pub type RoutineDrawWidgetFn =
    Arc<dyn Fn(String, String) -> BoxFuture<'static, Option<String>> + Send + Sync>;
pub type RoutineOnChangeFn = Arc<dyn Fn(Vec<RoutineJob>) + Send + Sync>;
pub type RoutineProfileIdFn = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;
pub type RoutineModelNameFn = Arc<dyn Fn(Option<&str>) -> String + Send + Sync>;
pub type RoutineRepoPathFn = Arc<dyn Fn(&str) -> Result<String, String> + Send + Sync>;
pub type RoutineAppendJournalFn =
    Arc<dyn Fn(String) -> BoxFuture<'static, Result<(), String>> + Send + Sync>;

#[derive(Clone, Default)]
pub struct RoutineJobToolDeps {
    pub data_dir: PathBuf,
    pub recover_sessions: bool,
    pub main_model: Option<String>,
    pub get_model_error: Option<RoutineModelErrorFn>,
    pub profile_names: Option<Vec<String>>,
    pub profile_names_fn: Option<Arc<dyn Fn() -> Vec<String> + Send + Sync>>,
    pub profile_id_for: Option<RoutineProfileIdFn>,
    pub model_name_for: Option<RoutineModelNameFn>,
    pub agent_id: Option<String>,
    pub workdir_root: Option<PathBuf>,
    pub skills_dir: Option<Vec<PathBuf>>,
    pub read_skill: Option<RoutineSkillResolver>,
    pub read_config: Option<RoutineSkillConfigReader>,
    pub execute: Option<RoutineExecuteFn>,
    pub status: Option<Arc<dyn Fn() -> Vec<super::scheduler::JobStatus> + Send + Sync>>,
    pub on_change: Option<RoutineOnChangeFn>,
    pub draw_widget: Option<RoutineDrawWidgetFn>,
    pub now: Option<RoutineNowFn>,
    pub policy: Option<Policy>,
    pub readable_repair_path: Option<RoutineRepoPathFn>,
    pub append_dreaming_journal: Option<RoutineAppendJournalFn>,
    pub routine_run_name: Option<String>,
    pub routine_report: Option<SharedReport>,
    pub non_interactive: bool,
}

impl RoutineJobToolDeps {
    pub fn current_profile_names(&self) -> Vec<String> {
        match &self.profile_names_fn {
            Some(names) => names(),
            None => self.profile_names.clone().unwrap_or_default(),
        }
    }

    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        RoutineJobToolDeps {
            data_dir: data_dir.into(),
            ..RoutineJobToolDeps::default()
        }
    }

    pub fn from_runner(deps: &RoutineRunnerDeps) -> Self {
        RoutineJobToolDeps {
            data_dir: deps.data_dir.clone(),
            recover_sessions: deps.recover_sessions,
            main_model: deps.main_model.clone(),
            get_model_error: deps.get_model_error.clone(),
            agent_id: Some(deps.agent_id.clone()),
            workdir_root: deps.workdir_root.clone(),
            skills_dir: deps.skills_dir.clone(),
            read_skill: deps.read_skill.clone(),
            read_config: deps.read_config.clone(),
            execute: deps.execute.clone(),
            policy: deps.policy.clone(),
            now: deps.now.clone(),
            ..RoutineJobToolDeps::default()
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct RoutineWidgetInput {
    pub title: String,
    pub brief: Option<String>,
    pub code: Option<String>,
    pub format: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct RoutineToolInput {
    pub action: String,
    pub name: Option<String>,
    pub title: Option<String>,
    pub schedule: Option<super::schedule::Schedule>,
    pub prompt: Option<String>,
    pub message: Option<String>,
    pub widget: Option<RoutineWidgetInput>,
    pub session_id: Option<String>,
    pub profile: Option<Option<String>>,
    pub context: Option<String>,
    pub skills: Option<Vec<String>>,
    pub paused: Option<bool>,
    pub script: Option<String>,
    pub no_agent: Option<bool>,
    pub notifications: Option<Option<RoutineNotifications>>,
    pub summary: Option<String>,
    pub status: Option<String>,
    pub journal: Option<bool>,
    pub old_path: Option<String>,
    pub new_path: Option<String>,
    pub expected_updated_at: Option<String>,
}

pub const ACTIONS: [&str; 12] = [
    "create",
    "list",
    "pause",
    "resume",
    "run",
    "delete",
    "edit",
    "log",
    "get_state",
    "clear_state",
    "repair_path",
    "undo_repair",
];

pub fn is_mutating_action(action: &str) -> bool {
    matches!(
        action,
        "create" | "pause" | "resume" | "delete" | "edit" | "repair_path" | "undo_repair"
    )
}

fn string_field(
    object: &serde_json::Map<String, Value>,
    key: &str,
) -> Result<Option<String>, String> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(format!("{key} must be a string")),
    }
}

fn bool_field(object: &serde_json::Map<String, Value>, key: &str) -> Result<Option<bool>, String> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(*value)),
        Some(_) => Err(format!("{key} must be a boolean")),
    }
}

fn check_len(key: &str, value: &str, min: usize, max: usize) -> Result<(), String> {
    let len = value.chars().count();
    if len < min || len > max {
        return Err(format!("{key} must have {min} to {max} characters"));
    }
    Ok(())
}

pub fn parse_tool_input(args: Value) -> Result<RoutineToolInput, String> {
    let object = args
        .as_object()
        .ok_or_else(|| "input must be an object".to_owned())?;
    let mut input = RoutineToolInput {
        action: "list".into(),
        ..RoutineToolInput::default()
    };
    if let Some(action) = string_field(object, "action")? {
        if !ACTIONS.contains(&action.as_str()) {
            return Err(format!("unknown action: {action}"));
        }
        input.action = action;
    }
    input.name = string_field(object, "name")?;
    if let Some(name) = &input.name {
        check_len("name", name, 1, 64)?;
    }
    input.title = string_field(object, "title")?;
    if let Some(title) = &input.title {
        let trimmed = title.trim();
        check_len("title", trimmed, 1, 96)?;
    }
    input.prompt = string_field(object, "prompt")?;
    if let Some(prompt) = &input.prompt
        && prompt.is_empty()
    {
        return Err("prompt must have at least 1 character".into());
    }
    input.message = string_field(object, "message")?;
    if let Some(message) = &input.message
        && message.is_empty()
    {
        return Err("message must have at least 1 character".into());
    }
    input.session_id = string_field(object, "sessionId")?;
    if let Some(session_id) = &input.session_id {
        check_len("sessionId", session_id, 1, 120)?;
    }
    match object.get("profile") {
        None => {}
        Some(Value::Null) => input.profile = Some(None),
        Some(Value::String(value)) => {
            check_len("profile", value, 1, 64)?;
            input.profile = Some(Some(value.clone()));
        }
        Some(_) => return Err("profile must be a string or null".into()),
    }
    input.context = string_field(object, "context")?;
    if let Some(context) = &input.context
        && context.chars().count() > 2000
    {
        return Err("context is too long".into());
    }
    if let Some(Value::Array(items)) = object.get("skills") {
        if items.len() > 20 {
            return Err("skills must have at most 20 entries".into());
        }
        let mut skills = Vec::new();
        for item in items {
            let Some(skill) = item.as_str() else {
                return Err("skills must be strings".into());
            };
            check_len("skill", skill, 1, 64)?;
            skills.push(skill.to_owned());
        }
        input.skills = Some(skills);
    } else if !matches!(object.get("skills"), None | Some(Value::Null)) {
        return Err("skills must be an array".into());
    }
    input.paused = bool_field(object, "paused")?;
    input.script = string_field(object, "script")?;
    if let Some(script) = &input.script
        && script.chars().count() > 20_000
    {
        return Err("script is too long".into());
    }
    input.no_agent = bool_field(object, "noAgent")?;
    match object.get("notifications") {
        None => {}
        Some(Value::Null) => input.notifications = Some(None),
        Some(value) => {
            let notifications: RoutineNotifications = serde_json::from_value(value.clone())
                .map_err(|error| format!("invalid notifications: {error}"))?;
            input.notifications = Some(Some(notifications));
        }
    }
    input.summary = string_field(object, "summary")?;
    if let Some(summary) = &input.summary {
        check_len("summary", summary, 1, 2000)?;
    }
    input.status = string_field(object, "status")?;
    if let Some(status) = &input.status
        && status != "success"
        && status != "failed"
    {
        return Err("status must be success or failed".into());
    }
    input.journal = bool_field(object, "journal")?;
    input.old_path = string_field(object, "oldPath")?;
    if let Some(path) = &input.old_path {
        check_len("oldPath", path, 1, 1024)?;
    }
    input.new_path = string_field(object, "newPath")?;
    if let Some(path) = &input.new_path {
        check_len("newPath", path, 1, 1024)?;
    }
    input.expected_updated_at = string_field(object, "expectedUpdatedAt")?;
    if let Some(Value::Object(widget)) = object.get("widget") {
        let title =
            string_field(widget, "title")?.ok_or_else(|| "widget.title is required".to_owned())?;
        let trimmed = title.trim();
        check_len("widget.title", trimmed, 1, 120)?;
        let brief = string_field(widget, "brief")?;
        if let Some(brief) = &brief {
            let trimmed = brief.trim();
            check_len("widget.brief", trimmed, 1, 60_000)?;
        }
        let code = string_field(widget, "code")?;
        if let Some(code) = &code
            && code.is_empty()
        {
            return Err("widget.code must have at least 1 character".into());
        }
        let format = string_field(widget, "format")?;
        if let Some(format) = &format
            && format != "html"
            && format != "svg"
        {
            return Err("widget format must be html or svg".into());
        }
        input.widget = Some(RoutineWidgetInput {
            title,
            brief,
            code,
            format,
        });
    } else if !matches!(object.get("widget"), None | Some(Value::Null)) {
        return Err("widget must be an object".into());
    }
    match object.get("schedule") {
        None | Some(Value::Null) => {}
        Some(value) => {
            let schedule: super::schedule::Schedule = serde_json::from_value(value.clone())
                .map_err(|error| format!("invalid schedule: {error}"))?;
            input.schedule = Some(schedule);
        }
    }
    Ok(input)
}

pub fn input_schema() -> Value {
    let notifications = json!({
        "type": "object",
        "properties": {
            "scriptPath": {
                "type": "string", "minLength": 1, "maxLength": 256,
                "description": "Relative .mjs collector path inside the profile data directory; with runtime \"codemode\" the file holds the body of an async function"
            },
            "runtime": {
                "type": "string", "enum": ["node", "codemode"],
                "description": "Collector runtime: node runs the file as a Node script (default); codemode runs it as a codemode async function body that can call core tools (including browser except handoff) and external tools, receives the previous cursor as `cursor`, and returns { cursor?, events }"
            },
            "intervalMs": {
                "type": "integer", "minimum": 1000, "maximum": 9007199254740991i64,
                "description": "Collection interval in milliseconds, independent of the routine schedule (at least one second)"
            },
            "prompt": {
                "type": "string", "minLength": 1, "maxLength": 8000,
                "description": "Recipe for reading the collected events: which fields to use, how to order them, what to summarize and what to keep whole"
            },
            "target": {
                "type": "string", "enum": ["isolated", "session"],
                "description": "Where a closed case is dispatched: \"isolated\" (default) opens a routine run, while \"session\" queues a named internal notice directly in the routine's bound chat session without a routine model run"
            },
            "cooldownMs": {
                "type": "integer", "minimum": 1000, "maximum": 9007199254740991i64,
                "description": "Quiet window per group before its turn starts; at least twice intervalMs so the collector sees another event before closing"
            },
            "maxWaitMs": {
                "type": "integer", "minimum": 1000, "maximum": 9007199254740991i64,
                "description": "Longest a group waits from its first event; needs cooldownMs and cannot be shorter than it"
            }
        },
        "required": ["scriptPath", "intervalMs", "prompt"]
    });
    json!({
        "type": "object",
        "properties": {
            "action": { "type": "string", "enum": ACTIONS },
            "name": {
                "type": "string", "minLength": 1, "maxLength": 64,
                "description": "Stable ID from list. Omit on create to generate one unless a specific ID is required."
            },
            "title": {
                "type": "string", "minLength": 1, "maxLength": 96,
                "description": "Short, natural name in the person's language. Set on create or change on edit without changing the ID."
            },
            "schedule": {
                "anyOf": [
                    {"type": "object", "properties": {"kind": {"type": "string", "const": "interval"}, "ms": {"type": "number"}}, "required": ["kind", "ms"]},
                    {"type": "object", "properties": {"kind": {"type": "string", "const": "hourly"}, "minute": {"type": "number"}}, "required": ["kind", "minute"]},
                    {"type": "object", "properties": {"kind": {"type": "string", "const": "daily"}, "hour": {"type": "number"}, "minute": {"type": "number"}}, "required": ["kind", "hour", "minute"]},
                    {"type": "object", "properties": {"kind": {"type": "string", "const": "weekly"}, "dayOfWeek": {"type": "number"}, "hour": {"type": "number"}, "minute": {"type": "number"}}, "required": ["kind", "dayOfWeek", "hour", "minute"]},
                    {"type": "object", "properties": {"kind": {"type": "string", "const": "cron"}, "expr": {"type": "string", "minLength": 1, "description": "5-field cron: minute hour day month weekday"}}, "required": ["kind", "expr"]},
                    {"type": "object", "properties": {"kind": {"type": "string", "const": "once"}, "runAt": {"type": "string", "minLength": 1, "description": "ISO timestamp; runs once, then completes"}}, "required": ["kind", "runAt"]},
                    {"type": "object", "properties": {"kind": {"type": "string", "const": "events"}}, "required": ["kind"], "description": "Runs only when its notification collector has a case; no clock"}
                ]
            },
            "prompt": { "type": "string", "minLength": 1 },
            "message": {
                "type": "string", "minLength": 1,
                "description": "Text already written for a one-shot; delivered as entered, without a prompt or script"
            },
            "widget": {
                "type": "object",
                "description": "Prepared widget delivered by a one-shot instead of a text message, from a brief or from code",
                "properties": {
                    "title": {"type": "string", "minLength": 1, "maxLength": 120},
                    "brief": {"type": "string", "minLength": 1, "maxLength": 60000, "description": "What it shows, written as in the widget tool"},
                    "code": {"type": "string", "minLength": 1, "description": "The html that the widget tool returned, instead of a brief"},
                    "format": {"type": "string", "enum": ["html", "svg"]}
                },
                "required": ["title"]
            },
            "sessionId": {
                "type": "string", "minLength": 1, "maxLength": 120,
                "description": "Chat session id from sessions that owns this routine's deliveries and journal entries. Required on create; on edit it moves the routine to that session."
            },
            "profile": {
                "description": "Model profile name for this routine's runs. Omit to inherit the bound session's model profile; set to null on edit to clear it.",
                "anyOf": [
                    {"type": "string", "minLength": 1, "maxLength": 64},
                    {"type": "null"}
                ]
            },
            "context": {
                "type": "string", "maxLength": 2000,
                "description": "Private context accompanying a prepared one-shot delivery."
            },
            "skills": {
                "type": "array", "maxItems": 20,
                "items": {"type": "string", "minLength": 1, "maxLength": 64}
            },
            "paused": { "type": "boolean" },
            "script": {
                "type": "string", "maxLength": 20000,
                "description": "Pre-run shell script; stdout injected as prompt context"
            },
            "noAgent": {
                "type": "boolean",
                "description": "Script-only: no LLM, stdout delivered verbatim (requires script)"
            },
            "notifications": {
                "anyOf": [notifications, {"type": "null"}],
                "description": "Notification intake for a model-driven routine that runs only on events: a collector script plus the recipe for reading its events. It has no schedule. With runtime \"codemode\" the collector file is a codemode async function body that can call core tools (including the browser except handoff) and external tools, receives the previous cursor as `cursor` and returns the batch; otherwise it runs as a Node script with KOU_NOTIFICATION_CURSOR. Set to null in edit to disable and give it a schedule in the same edit."
            },
            "summary": {
                "type": "string", "minLength": 1, "maxLength": 2000,
                "description": "State for log or evidence for a path repair"
            },
            "status": {
                "type": "string", "enum": ["success", "failed"],
                "description": "On log for your own run: whether the task completed or could not be completed"
            },
            "journal": {
                "type": "boolean",
                "description": "On Dreaming's own log, also submit this summary as an activity report for Journal"
            },
            "oldPath": {
                "type": "string", "minLength": 1, "maxLength": 1024,
                "description": "Broken absolute file path for repair_path"
            },
            "newPath": {
                "type": "string", "minLength": 1, "maxLength": 1024,
                "description": "Verified replacement absolute file path for repair_path"
            },
            "expectedUpdatedAt": {
                "type": "string",
                "description": "The existing routine's updatedAt from list, required for repair_path"
            }
        }
    })
}
