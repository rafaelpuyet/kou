// One-line preview of a tool call's primary argument for the live progress line:
// a per-tool argument map with a few special builders, falling back to common keys. Never panics.
mod labels;

use kou_protocol::ProgressOutcome;
use serde::Serialize;
use serde_json::Value;

pub use labels::{routine_title, tool_emoji};

/// Detail cap for one preview; the progress line adds the emoji and name on top.
const MAX_LEN: usize = 60;
/// Hard cap for the whole progress line, emoji and tool name included.
const LINE_MAX: usize = 100;
const SEPARATOR: &str = " \u{00B7} ";

fn one_line_value(value: Option<&Value>) -> String {
    let text = match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Bool(value)) => value.to_string(),
        Some(Value::Number(value)) => value.to_string(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| one_line_value(Some(item)))
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".to_owned(),
    };
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn is_present(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::String(text)) => !text.is_empty(),
        Some(_) => true,
    }
}

fn pick(args: &serde_json::Map<String, Value>, keys: &[&str]) -> String {
    for key in keys {
        let value = args.get(*key);
        if is_present(value) {
            return one_line_value(value);
        }
    }
    String::new()
}

fn clip(text: &str, max: usize) -> String {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= max {
        return text.to_owned();
    }
    let take = max.saturating_sub(1).max(1).min(chars.len());
    format!("{}…", chars[..take].iter().collect::<String>())
}

fn clip_words(text: &str, max: usize) -> String {
    if max == 0 {
        return String::new();
    }
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= max {
        return text.to_owned();
    }
    if max == 1 {
        return "…".to_owned();
    }
    let mut cut = max - 1;
    if cut < chars.len()
        && chars[cut] != ' '
        && chars[cut - 1] != ' '
        && let Some(space) = chars[..cut].iter().rposition(|&ch| ch == ' ')
        && space > 0
    {
        cut = space;
    }
    let head: String = chars[..cut].iter().collect();
    format!("{}…", head.trim_end())
}

fn basename(text: &str) -> String {
    let normalized = text.replace('\\', "/");
    let trimmed = normalized.trim_end_matches('/');
    trimmed.rsplit('/').next().unwrap_or("").to_owned()
}

fn is_path_key(key: &str) -> bool {
    matches!(key, "path" | "file" | "filename")
}

fn primary_arg(tool: &str) -> Option<&'static str> {
    match tool {
        "read" | "write" | "edit" => Some("path"),
        "bash" => Some("command"),
        "search_files" => Some("query"),
        "search_history" => Some("keyword"),
        "skill" => Some("name"),
        "delegate_task" => Some("prompt"),
        "gmail" => Some("query"),
        "calendar" => Some("timeMin"),
        _ => None,
    }
}

const FALLBACK_KEYS: &[&str] = &[
    "query", "keyword", "text", "command", "path", "url", "name", "prompt", "goal", "action",
    "question",
];

/// Tools whose own chat card covers the result, so their progress row would duplicate it.
const SILENT_PROGRESS_TOOLS: &[&str] = &["clarify", "widget", "view"];

pub fn is_silent_tool_progress(tool: &str) -> bool {
    SILENT_PROGRESS_TOOLS.contains(&tool)
}

fn join_parts(parts: &[String]) -> String {
    parts
        .iter()
        .filter(|part| !part.is_empty())
        .cloned()
        .collect::<Vec<_>>()
        .join(" ")
}

fn special_preview(tool: &str, args: &serde_json::Map<String, Value>) -> Option<String> {
    let preview = match tool {
        "process_manage" => join_parts(&[
            pick(args, &["action"]),
            clip(&pick(args, &["session_id"]), 16),
        ]),
        "browser" => join_parts(&[
            pick(args, &["action"]),
            clip(
                &pick(
                    args,
                    &[
                        "query", "url", "do", "ref", "question", "js", "selector", "value",
                    ],
                ),
                60,
            ),
        ]),
        "gmail" => join_parts(&[
            pick(args, &["action"]),
            clip(&pick(args, &["query", "q", "id"]), 60),
        ]),
        "calendar" => {
            let action = pick(args, &["action"]);
            let action = if action.is_empty() {
                "events".to_owned()
            } else {
                action
            };
            join_parts(&[
                action,
                clip(&pick(args, &["timeMin", "timeMax", "calendarId"]), 60),
            ])
        }
        "routine" => {
            let title = routine_title(&pick(args, &["name"]), &pick(args, &["title"]));
            join_parts(&[pick(args, &["action"]), clip(&title, 60)])
        }
        "transcribe" => {
            let file = pick(args, &["path", "filename"]);
            let shown = if file.is_empty() {
                String::new()
            } else {
                basename(&file)
            };
            join_parts(&[shown, pick(args, &["language"])])
        }
        _ => return None,
    };
    Some(clip_words(&preview, MAX_LEN))
}

pub fn build_tool_preview(tool_name: &str, args: Option<&Value>) -> String {
    let Some(Value::Object(args)) = args else {
        return String::new();
    };
    if args.is_empty() {
        return String::new();
    }
    if tool_name == "bash" {
        let description = pick(args, &["description"]);
        if !description.is_empty() {
            return clip_words(&description, MAX_LEN);
        }
    }
    if let Some(preview) = special_preview(tool_name, args) {
        return preview;
    }
    let key = primary_arg(tool_name).or_else(|| {
        FALLBACK_KEYS
            .iter()
            .copied()
            .find(|key| is_present(args.get(*key)))
    });
    let Some(key) = key else {
        return String::new();
    };
    let value = args.get(key);
    let selected = match value {
        Some(Value::Array(items)) => items.first(),
        other => other,
    };
    let text = one_line_value(selected);
    if text.is_empty() {
        return String::new();
    }
    let shown = if is_path_key(key) {
        let base = basename(&text);
        if base.is_empty() { text } else { base }
    } else {
        text
    };
    clip_words(&shown, MAX_LEN)
}

fn tool_head(tool_name: &str) -> String {
    let emoji = tool_emoji(tool_name);
    let inner_max = LINE_MAX.saturating_sub(emoji.chars().count() + 3);
    let inner = if tool_name.chars().count() <= inner_max {
        tool_name.to_owned()
    } else {
        clip_words(tool_name, inner_max.max(1))
    };
    format!("{emoji} *{inner}*")
}

/// One-line rendering `{emoji} *{tool}* · {detail}`; an empty detail, or one repeating the tool
/// name, drops the separator.
pub fn format_tool_progress(tool_name: &str, detail: &str) -> String {
    let head = tool_head(tool_name);
    let text = detail.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.is_empty() || text == tool_name {
        return head;
    }
    let prefix = format!("{head}{SEPARATOR}");
    let room = LINE_MAX.saturating_sub(prefix.chars().count());
    if room < 2 {
        return head;
    }
    format!("{prefix}{}", clip_words(&text, MAX_LEN.min(room)))
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ToolProgress {
    pub tool: String,
    pub detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub outcome: Option<ProgressOutcome>,
}

fn is_truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(number)) => number.as_f64().is_some_and(|value| value != 0.0),
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

fn confirmed(
    ordinary: ToolProgress,
    outcome: ProgressOutcome,
    title: Option<&Value>,
) -> ToolProgress {
    let Some(title) = title.and_then(Value::as_str) else {
        return ordinary;
    };
    if title.trim().is_empty() {
        return ordinary;
    }
    ToolProgress {
        tool: ordinary.tool,
        outcome: Some(outcome),
        detail: clip(
            &title.split_whitespace().collect::<Vec<_>>().join(" "),
            MAX_LEN,
        ),
    }
}

fn routine_outcome(action: &str) -> Option<ProgressOutcome> {
    match action {
        "edit" => Some(ProgressOutcome::RoutineEdited),
        "pause" => Some(ProgressOutcome::RoutinePaused),
        "resume" => Some(ProgressOutcome::RoutineResumed),
        "delete" => Some(ProgressOutcome::RoutineDeleted),
        _ => None,
    }
}

/// Only confirmed changes expose a short title. Never forward arbitrary tool results.
pub fn tool_progress(tool: &str, input: Option<&Value>, output: Option<&Value>) -> ToolProgress {
    let ordinary = ToolProgress {
        tool: tool.to_owned(),
        detail: build_tool_preview(tool, input),
        outcome: None,
    };
    let Some(Value::Object(input)) = input else {
        return ordinary;
    };
    let Some(Value::Object(result)) = output else {
        return ordinary;
    };
    let Some(action) = input.get("action") else {
        return ordinary;
    };
    if result.get("ok") != Some(&Value::Bool(true)) {
        return ordinary;
    }
    let action = action.as_str().unwrap_or("");
    if tool == "todo" && action == "add" && is_truthy(result.get("created")) {
        let title = result
            .get("item")
            .and_then(Value::as_object)
            .and_then(|item| item.get("title"));
        return confirmed(ordinary, ProgressOutcome::TaskCreated, title);
    }
    if tool == "todo"
        && action == "delete"
        && is_truthy(result.get("deleted"))
        && result.get("closed_logged") == Some(&Value::Bool(true))
    {
        return confirmed(ordinary, ProgressOutcome::TaskClosed, result.get("title"));
    }
    if tool == "routine" {
        if action == "create"
            && let Some(created) = result.get("created").and_then(Value::as_str)
        {
            let title = result
                .get("job")
                .and_then(Value::as_object)
                .and_then(|job| job.get("title"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let title = routine_title(created, title);
            return confirmed(
                ordinary,
                ProgressOutcome::RoutineCreated,
                Some(&Value::String(title)),
            );
        }
        if let Some(outcome) = routine_outcome(action) {
            return confirmed(ordinary, outcome, result.get("title"));
        }
    }
    ordinary
}
