//! The actions each registered tool exposes to the per-action permission settings.
pub const TOOL_ACTIONS: [(&str, &[&str]); 15] = [
    (
        "memory",
        &["search", "list", "read", "write", "move", "delete"],
    ),
    (
        "manual",
        &["search", "list", "read", "write", "move", "delete"],
    ),
    (
        "routine",
        &[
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
        ],
    ),
    (
        "todo",
        &["add", "list", "get", "update", "delete", "notify"],
    ),
    ("sessions", &["list", "create", "rename"]),
    (
        "record",
        &[
            "set_save", "set_list", "save", "get", "search", "link", "unlink",
        ],
    ),
    (
        "browser",
        &[
            "search", "open", "read", "ask", "find", "act", "tabs", "shot", "eval", "handoff",
        ],
    ),
    ("codemode", &["list", "describe", "run"]),
    ("widget", &["show"]),
    ("vault", &["list", "fill"]),
    (
        "process_manage",
        &[
            "list", "poll", "log", "wait", "kill", "write", "submit", "close",
        ],
    ),
    (
        "delegate_task",
        &["start", "send", "tail", "list", "finish"],
    ),
    ("skill", &["view", "list", "reset"]),
    ("gmail", &["search", "read"]),
    ("calendar", &["events"]),
];

pub fn tool_actions(name: &str) -> Vec<String> {
    TOOL_ACTIONS
        .iter()
        .find(|(tool, _)| *tool == name)
        .map(|(_, actions)| actions.iter().map(|action| (*action).to_owned()).collect())
        .unwrap_or_default()
}
