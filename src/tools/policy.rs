//! Permission policy: every tool and every action is allowed by default with no approval. The
//! person may configure `permissions.tools` (a legacy string rule for the whole tool or an object
//! with per-action rules and `*`) and `permissions.exec` rules that ask or deny.
use std::collections::BTreeMap;
use std::fs::OpenOptions;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

use chrono::{SecondsFormat, Utc};
use kou_protocol::{ApprovalReasonCode, TextParam, TextParams};
use serde_json::Value;

pub const APPROVAL_UNAVAILABLE_REASON: &str =
    "This action requires approval, and no person is available to approve it in this run";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermissionMode {
    Auto,
    Ask,
    Blocked,
}

impl PermissionMode {
    pub fn as_str(self) -> &'static str {
        match self {
            PermissionMode::Auto => "auto",
            PermissionMode::Ask => "ask",
            PermissionMode::Blocked => "blocked",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ActionRule {
    Auto,
    Ask,
    Deny,
}

impl ActionRule {
    fn parse(value: &str) -> Option<Self> {
        match value {
            "auto" => Some(ActionRule::Auto),
            "ask" => Some(ActionRule::Ask),
            "deny" => Some(ActionRule::Deny),
            _ => None,
        }
    }
}

/// A legacy string for the whole tool, or an object keyed by action with an optional `*`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ToolRule {
    Whole(ActionRule),
    Actions(BTreeMap<String, ActionRule>),
}

const UNSAFE_RULE_KEYS: [&str; 3] = ["__proto__", "constructor", "prototype"];

/// Normalizes one rule entry: legacy strings stay whole-tool rules, objects keep only valid
/// action entries. `auto` is kept only when a `*` default makes it meaningful.
pub fn normalize_tool_rule(value: &Value) -> Option<ToolRule> {
    if let Some(text) = value.as_str() {
        return match ActionRule::parse(text)? {
            ActionRule::Ask => Some(ToolRule::Whole(ActionRule::Ask)),
            ActionRule::Deny => Some(ToolRule::Whole(ActionRule::Deny)),
            ActionRule::Auto => None,
        };
    }
    let Value::Object(map) = value else {
        return None;
    };
    let mut entries = BTreeMap::new();
    for (key, raw) in map {
        if key.trim().is_empty() || UNSAFE_RULE_KEYS.contains(&key.as_str()) {
            return None;
        }
        let rule = raw.as_str().and_then(ActionRule::parse)?;
        entries.insert(key.clone(), rule);
    }
    let star = entries.get("*").copied();
    let mut out = BTreeMap::new();
    if matches!(star, Some(ActionRule::Ask) | Some(ActionRule::Deny)) {
        out.insert("*".to_owned(), star.expect("star"));
    }
    for (key, rule) in entries {
        if key == "*" {
            continue;
        }
        if rule == ActionRule::Auto && !out.contains_key("*") {
            continue;
        }
        out.insert(key, rule);
    }
    (!out.is_empty()).then_some(ToolRule::Actions(out))
}

#[derive(Debug, Clone, PartialEq)]
pub struct PolicyVerdict {
    pub mode: PermissionMode,
    pub reason: String,
    pub reason_code: Option<ApprovalReasonCode>,
    pub reason_params: Option<TextParams>,
}

impl PolicyVerdict {
    pub fn allowed(&self) -> bool {
        self.mode != PermissionMode::Blocked
    }

    fn new(mode: PermissionMode, reason: impl Into<String>) -> Self {
        PolicyVerdict {
            mode,
            reason: reason.into(),
            reason_code: None,
            reason_params: None,
        }
    }

    fn with_reason(mut self, code: ApprovalReasonCode, params: Option<TextParams>) -> Self {
        self.reason_code = Some(code);
        self.reason_params = params;
        self
    }
}

/// Text parameters for a copy key: the reason names what is being approved.
fn params(pairs: &[(&str, &str)]) -> Option<TextParams> {
    let mut out = TextParams::new();
    for (key, value) in pairs {
        out.insert((*key).to_owned(), TextParam::Text((*value).to_owned()));
    }
    Some(out)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApprovalAnswer {
    Once,
    No,
    Expired,
    Unavailable,
    Interrupted,
    Unrecognized,
}

pub fn parse_approval_answer(raw: &str) -> ApprovalAnswer {
    match raw.trim().to_lowercase().as_str() {
        "once" | "o" | "1" | "yes" | "y" => ApprovalAnswer::Once,
        "no" | "n" => ApprovalAnswer::No,
        "expired" => ApprovalAnswer::Expired,
        "unavailable" => ApprovalAnswer::Unavailable,
        "interrupted" => ApprovalAnswer::Interrupted,
        _ => ApprovalAnswer::Unrecognized,
    }
}

/// The preview a person reads before approving: the arguments, clipped.
pub fn preview_args(args: Option<&Value>, max: usize) -> String {
    let Some(args) = args else {
        return String::new();
    };
    let text = serde_json::to_string(args).unwrap_or_else(|_| "[non-serializable]".to_owned());
    if text.chars().count() <= max {
        text
    } else {
        format!("{}…", text.chars().take(max).collect::<String>())
    }
}

/// A shell pattern matched anywhere in the command (the original tests the whole string with an
/// unanchored expression), case-insensitively: `*` spans anything, `?` one character, and the
/// rest is literal, so `rm *` also covers a command chained after `&&`.
fn glob_matches(pattern: &str, command: &str) -> bool {
    fn walk(pattern: &[char], text: &[char]) -> bool {
        match pattern.first() {
            None => true,
            Some('*') => {
                let rest = &pattern[1..];
                (0..=text.len()).any(|skip| walk(rest, &text[skip..]))
            }
            Some('?') => !text.is_empty() && walk(&pattern[1..], &text[1..]),
            Some(&expected) => {
                !text.is_empty() && text[0] == expected && walk(&pattern[1..], &text[1..])
            }
        }
    }
    let pattern: Vec<char> = pattern.to_lowercase().chars().collect();
    let command: Vec<char> = command.to_lowercase().chars().collect();
    (0..=command.len()).any(|start| walk(&pattern, &command[start..]))
}

#[derive(Debug, Clone, Default)]
pub struct PolicyOptions {
    pub tool_rules: BTreeMap<String, ToolRule>,
    pub exec_ask: Vec<String>,
    pub exec_deny: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct Policy {
    /// Shared by every copy, so an edited rule applies everywhere at once.
    rules: Arc<RwLock<Arc<PolicyOptions>>>,
    mcp: BTreeMap<String, McpAccess>,
    /// Where the connector manifests with their access rules live.
    data_dir: Option<PathBuf>,
}

/// What the manifest of one MCP server allows, as far as the policy cares.
#[derive(Debug, Clone, Default)]
pub struct McpAccess {
    pub read_only: bool,
    pub ask: bool,
    pub tools: BTreeMap<String, ActionRule>,
    /// A manifest that could not be read blocks every call to its server.
    pub invalid: Option<String>,
}

impl Policy {
    pub fn new(options: PolicyOptions) -> Self {
        Policy {
            rules: Arc::new(RwLock::new(Arc::new(options))),
            ..Policy::default()
        }
    }

    pub fn with_data_dir(mut self, data_dir: impl Into<PathBuf>) -> Self {
        self.data_dir = Some(data_dir.into());
        self
    }

    pub fn update_rules(&self, options: PolicyOptions) {
        *self
            .rules
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Arc::new(options);
    }

    pub fn with_mcp_access(mut self, server: &str, access: McpAccess) -> Self {
        self.mcp.insert(server.to_owned(), access);
        self
    }

    fn rules(&self) -> Arc<PolicyOptions> {
        self.rules
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    fn access_of(&self, server: &str) -> McpAccess {
        self.mcp.get(server).cloned().unwrap_or_else(|| {
            self.data_dir
                .as_deref()
                .map(|dir| crate::mcp::policy_access(dir, server))
                .unwrap_or_default()
        })
    }

    fn rule_for(&self, name: &str, action: Option<&str>) -> ActionRule {
        let rules = self.rules();
        let Some(rule) = rules.tool_rules.get(name) else {
            return ActionRule::Auto;
        };
        match rule {
            ToolRule::Whole(rule) => *rule,
            ToolRule::Actions(map) => {
                if let Some(action) = action
                    && let Some(rule) = map.get(action)
                {
                    return *rule;
                }
                if let Some(star) = map.get("*") {
                    return *star;
                }
                if action.is_none() && map.len() == 1 {
                    return map.values().next().copied().unwrap_or(ActionRule::Auto);
                }
                ActionRule::Auto
            }
        }
    }

    /// `memory` and `manual` were gated per operation; a saved rule under one of those names still
    /// applies, and the stricter of the two wins.
    fn effective_rule(&self, name: &str, action: Option<&str>) -> ActionRule {
        let rule = self.rule_for(name, action);
        if !matches!(name, "memory" | "manual") || action.is_none() {
            return rule;
        }
        let legacy = self.rule_for(&format!("{name}_{}", action.unwrap_or_default()), None);
        if rule == ActionRule::Deny || legacy == ActionRule::Deny {
            return ActionRule::Deny;
        }
        if rule == ActionRule::Ask || legacy == ActionRule::Ask {
            return ActionRule::Ask;
        }
        ActionRule::Auto
    }

    fn matching_rule(&self, command: &str, rules: &[String]) -> Option<String> {
        rules
            .iter()
            .map(|rule| rule.trim())
            .filter(|rule| !rule.is_empty())
            .find(|rule| glob_matches(rule, command))
            .map(str::to_owned)
    }

    pub fn check(&self, tool_name: &str, args: Option<&Value>) -> PolicyVerdict {
        let name = tool_name.trim();
        let object = args.and_then(Value::as_object);
        let action = object
            .and_then(|object| object.get("action"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|action| !action.is_empty());
        let rule = self.effective_rule(name, action);

        if name == "mcp" {
            if rule == ActionRule::Deny {
                return PolicyVerdict::new(
                    PermissionMode::Blocked,
                    format!("explicit deny rule for tool \"{name}\""),
                );
            }
            let server = object
                .and_then(|object| object.get("server"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let tool = object
                .and_then(|object| object.get("tool"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let read_only_flag = object
                .and_then(|object| object.get("readOnly"))
                .and_then(Value::as_bool)
                == Some(true);
            let label = format!("tool \"{tool}\" on server \"{server}\"");
            let access = self.access_of(server);
            if let Some(reason) = &access.invalid {
                return PolicyVerdict::new(
                    PermissionMode::Blocked,
                    format!("MCP {label} denied: {reason}"),
                );
            }
            if access.tools.get(tool) == Some(&ActionRule::Deny) {
                return PolicyVerdict::new(
                    PermissionMode::Blocked,
                    format!("explicit deny rule for MCP {label}"),
                );
            }
            if access.read_only && !read_only_flag {
                return PolicyVerdict::new(
                    PermissionMode::Blocked,
                    format!(
                        "MCP {label} is blocked: server access is read-only and this tool is not marked read-only"
                    ),
                );
            }
            if rule == ActionRule::Ask {
                return PolicyVerdict::new(
                    PermissionMode::Ask,
                    format!("MCP {label} asks for approval (global rule)"),
                )
                .with_reason(
                    ApprovalReasonCode::McpAskGlobal,
                    params(&[("server", server), ("tool", tool)]),
                );
            }
            if access.ask || access.tools.get(tool) == Some(&ActionRule::Ask) {
                return PolicyVerdict::new(
                    PermissionMode::Ask,
                    format!("MCP {label} asks for approval"),
                )
                .with_reason(
                    ApprovalReasonCode::McpAsk,
                    params(&[("server", server), ("tool", tool)]),
                );
            }
            return PolicyVerdict::new(PermissionMode::Auto, format!("MCP {label} allowed"));
        }

        if name == "vault" {
            if rule == ActionRule::Deny {
                return PolicyVerdict::new(
                    PermissionMode::Blocked,
                    format!("explicit deny rule for tool \"{name}\""),
                );
            }
            if action == Some("fill") {
                let card = object
                    .and_then(|object| object.get("type"))
                    .and_then(Value::as_str)
                    == Some("card");
                return PolicyVerdict::new(
                    PermissionMode::Ask,
                    if card {
                        "card payment requires manual approval"
                    } else {
                        "filling a saved credential requires manual approval"
                    },
                )
                .with_reason(
                    if card {
                        ApprovalReasonCode::VaultCard
                    } else {
                        ApprovalReasonCode::VaultLogin
                    },
                    None,
                );
            }
            if rule == ActionRule::Ask {
                return PolicyVerdict::new(PermissionMode::Ask, "tool \"vault\" asks for approval")
                    .with_reason(ApprovalReasonCode::VaultAsk, None);
            }
            return PolicyVerdict::new(PermissionMode::Auto, "tool \"vault\" allowed");
        }

        if matches!(name, "bash" | "exec") {
            let command = match args {
                Some(Value::String(command)) => command.clone(),
                _ => object
                    .and_then(|object| object.get("command"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
            };
            if let Some(denied) = self.matching_rule(&command, &self.rules().exec_deny) {
                return PolicyVerdict::new(
                    PermissionMode::Blocked,
                    format!("command matches deny rule \"{denied}\""),
                );
            }
            if rule == ActionRule::Deny {
                return PolicyVerdict::new(
                    PermissionMode::Blocked,
                    format!("explicit deny rule for tool \"{name}\""),
                );
            }
            if rule == ActionRule::Ask {
                return PolicyVerdict::new(
                    PermissionMode::Ask,
                    format!("tool \"{name}\" asks for approval"),
                )
                .with_reason(ApprovalReasonCode::ToolAsk, params(&[("tool", name)]));
            }
            if let Some(asked) = self.matching_rule(&command, &self.rules().exec_ask) {
                return PolicyVerdict::new(
                    PermissionMode::Ask,
                    format!("command matches ask rule \"{asked}\""),
                )
                .with_reason(
                    ApprovalReasonCode::CommandAsk,
                    params(&[("pattern", &asked)]),
                );
            }
            return PolicyVerdict::new(PermissionMode::Auto, format!("tool \"{name}\" allowed"));
        }

        if rule == ActionRule::Deny {
            return PolicyVerdict::new(
                PermissionMode::Blocked,
                format!("explicit deny rule for tool \"{name}\""),
            );
        }
        if rule == ActionRule::Ask {
            return PolicyVerdict::new(
                PermissionMode::Ask,
                format!("tool \"{name}\" asks for approval"),
            )
            .with_reason(ApprovalReasonCode::ToolAsk, params(&[("tool", name)]));
        }
        PolicyVerdict::new(PermissionMode::Auto, format!("tool \"{name}\" allowed"))
    }
}

fn audit_args(tool: &str, args: Option<&Value>) -> Value {
    if tool == "search_files" {
        let path = args
            .and_then(Value::as_object)
            .and_then(|object| object.get("path"))
            .cloned()
            .unwrap_or(Value::Null);
        return serde_json::json!({"path": path});
    }
    if tool == "process_manage"
        && let Some(value) = args
        && let Some(object) = value.as_object()
    {
        let mut operation = object.clone();
        let data = operation.remove("data");
        if let Some(Value::String(text)) = data {
            operation.insert(
                "stdinChars".to_owned(),
                Value::Number(text.chars().count().into()),
            );
        }
        return Value::Object(operation);
    }
    args.cloned().unwrap_or(Value::Null)
}

/// Appends one audit line under `<dataDir>/events/<day>.jsonl`; fails closed at the caller.
pub fn record_audit(
    data_dir: &Path,
    tool: &str,
    decision: &str,
    mode: Option<&str>,
    reason: &str,
    args: Option<&Value>,
) -> std::io::Result<()> {
    let dir = data_dir.join("events");
    std::fs::create_dir_all(&dir)?;
    let now = Utc::now();
    let day = now.format("%Y-%m-%d").to_string();
    let args_object = args.and_then(Value::as_object);
    let command = args_object
        .and_then(|object| object.get("command"))
        .and_then(Value::as_str)
        .map(crate::review::redact);
    let cwd = args_object
        .and_then(|object| object.get("cwd"))
        .and_then(Value::as_str)
        .and_then(|cwd| std::path::absolute(data_dir.join(cwd)).ok())
        .map(|path| path.to_string_lossy().into_owned());
    let preview = preview_args(Some(&audit_args(tool, args)), 2000);
    let mut entry = serde_json::Map::new();
    entry.insert(
        "ts".to_owned(),
        Value::String(now.to_rfc3339_opts(SecondsFormat::Millis, true)),
    );
    entry.insert("tool".to_owned(), Value::String(tool.to_owned()));
    entry.insert("decision".to_owned(), Value::String(decision.to_owned()));
    entry.insert(
        "reason".to_owned(),
        Value::String(crate::review::redact(reason)),
    );
    entry.insert(
        "mode".to_owned(),
        Value::String(
            mode.unwrap_or(if decision == "allow" {
                "auto"
            } else {
                "blocked"
            })
            .to_owned(),
        ),
    );
    if let Some(command) = command {
        entry.insert("command".to_owned(), Value::String(command));
    }
    if let Some(cwd) = cwd {
        entry.insert("cwd".to_owned(), Value::String(cwd));
    }
    if !preview.is_empty() {
        entry.insert(
            "argsPreview".to_owned(),
            Value::String(crate::review::redact(&preview)),
        );
    }
    let line = serde_json::to_string(&Value::Object(entry))
        .map_err(|error| std::io::Error::other(error.to_string()))?;
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join(format!("{day}.jsonl")))?;
    writeln!(file, "{line}")
}
