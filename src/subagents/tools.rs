//! The delegate_task tool: schema, description and the Tool implementation backed by the
//! injected runtime. Tool work is filtered so workers cannot recurse or talk to the person.
use std::collections::BTreeMap;
use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::runtime::DelegateRuntime;
use super::sessions::SessionView;
use crate::tools::registry::{Tool, ToolError, ToolOutput};

const DELEGATE_TASK_EXCLUDED_TOOL_NAMES: &[&str] = &[
    "delegate_task",
    "spawn",
    "spawn_subagent",
    "message_user",
    "send_message",
    "wait_for_responses",
    "clarify",
    "react_to_message",
    "call",
    "widget",
    "speak",
];

pub const DELEGATE_TASK_MAX_GOAL_CHARS: usize = 10_000;
pub const DELEGATE_TASK_MAX_CONTEXT_CHARS: usize = 10_000;
pub const DELEGATE_TASK_DEFAULT_MAX_OUTPUT_CHARS: usize = 4_000;
pub const DELEGATE_TASK_MAX_SESSIONS: usize = 10;

pub const DELEGATION_SYSTEM: &str = "# Your session as a subagent

This session is yours and keeps its history. The text you finish with is the notice that the run that sent you receives, so a conclusion, a question that only it can settle or a failure all go there in plain words.

What you change is shared with everybody else. Others may be working at the same time, so stay within the part you were given and respect what you find changed. If somebody already achieved the result, that is your answer. Changes to routines are proposed in your answer, and a step that needs an approval is returned saying which step it is and what decision it needs.

A new message in this session continues the same work. Read it over what you already did, keep what still holds and drop what it replaces. If it interrupted an action halfway, look at how it ended up before repeating it. When a reviewer sends the work back, its feedback says what is missing, and the rest stays as it was.";

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegateTaskResult {
    pub action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sessions: Option<Vec<SessionView>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

struct InspectRoutinesTool {
    source: Arc<dyn Tool>,
}

impl Tool for InspectRoutinesTool {
    fn name(&self) -> &str {
        self.source.name()
    }

    fn description(&self) -> String {
        "Inspect nextRunAt with list. Use get_state by name for recent results and progress. Report proposed changes to your parent."
            .to_owned()
    }

    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "action": { "type": "string", "enum": ["list", "get_state"] },
                "name": { "type": "string" }
            },
            "required": ["action"]
        })
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let action = args
                .get("action")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if !matches!(action, "list" | "get_state") {
                return Ok(ToolOutput::text(
                    json!({
                        "error": "Only list and get_state are available. Return the proposed change to your parent."
                    })
                    .to_string(),
                ));
            }
            let mut forwarded = serde_json::Map::new();
            forwarded.insert("action".to_owned(), Value::String(action.to_owned()));
            if let Some(name) = args.get("name").and_then(Value::as_str) {
                forwarded.insert("name".to_owned(), Value::String(name.to_owned()));
            }
            self.source.run(Value::Object(forwarded)).await
        })
    }
}

pub fn inspect_routines_tool(source: Arc<dyn Tool>) -> Arc<dyn Tool> {
    Arc::new(InspectRoutinesTool { source })
}

/// Filters a live tool map for a worker and narrows the routine tool to inspection.
pub fn filter_delegate_task_tool_map(
    active: &BTreeMap<String, Arc<dyn Tool>>,
    allowed: Option<&[String]>,
) -> BTreeMap<String, Arc<dyn Tool>> {
    let allow: Option<Vec<&str>> = allowed.map(|names| {
        names
            .iter()
            .map(|name| name.trim())
            .filter(|name| !name.is_empty())
            .collect()
    });
    let mut out = BTreeMap::new();
    for (name, tool) in active {
        if DELEGATE_TASK_EXCLUDED_TOOL_NAMES.contains(&name.as_str()) {
            continue;
        }
        if let Some(allow) = &allow
            && !allow.contains(&name.as_str())
        {
            continue;
        }
        let tool = if name == "routine" {
            inspect_routines_tool(tool.clone())
        } else {
            tool.clone()
        };
        out.insert(name.clone(), tool);
    }
    out
}

pub fn delegate_task_description(profile_names: Option<&[String]>) -> String {
    delegate_task_description_with(profile_names, true)
}

/// `handle_turn` mirrors the baseline tool description: routine subagents run on the fork
/// path and can only be read back with `tail`, while chat subagents arrive after the turn.
pub fn delegate_task_description_with(
    profile_names: Option<&[String]>,
    handle_turn: bool,
) -> String {
    let profile_note = match profile_names {
        Some(names) if !names.is_empty() => format!(
            " Model profiles available for the profile field: {}.",
            names.join(", ")
        ),
        _ => String::new(),
    };
    let middle = if handle_turn {
        "The result arrives after your turn. "
    } else {
        "Only the calling routine sees this session. Use tail to read the tagged result. "
    };
    format!(
        "Manages subagent sessions with their own history. Actions: start (launch with prompt and optional context; goal true runs it as a goal), send (new prompt, interrupts current run), tail (recent output), list (your own sessions and running state), finish (delete session). In a goal session a fresh reviewer checks the final answer against the goal after each run: it either approves (the result arrives as finished), returns feedback to the same session to keep working, or aborts the goal when a wall stops it. A send in a goal session replaces the whole goal and keeps the history. Set profile on start or send to run the subagent with that model profile; omit it on start to inherit this session's profile, or pass an empty string for the default model. {profile_note}The subagent's final text is its notice. {middle}Recursion, scheduling and talking to the user stay with you."
    )
}

pub fn delegate_task_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "action": {
                "type": "string",
                "enum": ["start", "send", "tail", "list", "finish"],
                "description": "What to do"
            },
            "prompt": {
                "type": "string",
                "minLength": 1,
                "maxLength": DELEGATE_TASK_MAX_GOAL_CHARS,
                "description": "Prompt for start; in a goal session it is the goal. Also the new prompt or goal for send"
            },
            "goal": {
                "type": "boolean",
                "description": "start only: true runs the session in goal mode (the prompt is the goal, checked by a reviewer until approved or aborted). Default false"
            },
            "context": {
                "type": "string",
                "maxLength": DELEGATE_TASK_MAX_CONTEXT_CHARS,
                "description": "Context for start"
            },
            "name": {
                "type": "string",
                "maxLength": 64,
                "description": "Optional session name"
            },
            "sessionId": {
                "type": "string",
                "description": "Session id for send/tail/finish"
            },
            "profile": {
                "type": "string",
                "maxLength": 64,
                "description": "start/send: model profile name for the subagent (see description for available profiles). Omit on start to inherit this session's profile; empty string uses the default model"
            }
        },
        "required": ["action"]
    })
}

pub struct DelegateTaskTool {
    runtime: DelegateRuntime,
    for_chat: bool,
}

impl DelegateTaskTool {
    pub fn new(runtime: DelegateRuntime) -> Self {
        DelegateTaskTool {
            runtime,
            for_chat: true,
        }
    }

    /// A routine reads its subagents back itself: nothing wakes a chat with their result.
    pub fn for_routine(runtime: DelegateRuntime) -> Self {
        DelegateTaskTool {
            runtime,
            for_chat: false,
        }
    }
}

impl Tool for DelegateTaskTool {
    fn name(&self) -> &str {
        "delegate_task"
    }

    fn description(&self) -> String {
        let names = self.runtime.current_profile_names();
        delegate_task_description_with(names.as_deref(), self.for_chat)
    }

    fn parameters(&self) -> Value {
        delegate_task_schema()
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let action = args
                .get("action")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let result = self.runtime.handle(&action, &args).await;
            let text = serde_json::to_string(&result)
                .map_err(|error| ToolError::Failed(error.to_string()))?;
            Ok(ToolOutput::text(text))
        })
    }
}

pub type SharedDelegateTaskTool = Arc<DelegateTaskTool>;
