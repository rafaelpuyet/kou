// Background self-improvement: a fork reviews recent conversation using its own system prompt.
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

use crate::agent::transcript::background_evidence;
use crate::llm::messages::ChatMessage;
use crate::session::{TranscriptMessage, TranscriptRole};

pub const REVIEW_THRESHOLD_USER_MESSAGES: u64 = 10;
pub const REVIEW_THRESHOLD_TOOL_CALLS: u64 = 30;
pub const REVIEW_THRESHOLD_OUTPUT_TOKENS: u64 = 30_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReviewThresholds {
    pub user_messages: u64,
    pub tool_calls: u64,
    pub output_tokens: u64,
}

impl Default for ReviewThresholds {
    fn default() -> Self {
        ReviewThresholds {
            user_messages: REVIEW_THRESHOLD_USER_MESSAGES,
            tool_calls: REVIEW_THRESHOLD_TOOL_CALLS,
            output_tokens: REVIEW_THRESHOLD_OUTPUT_TOKENS,
        }
    }
}

/// Tracks three counters since the last review; the first threshold hit fires.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReviewCadence {
    pub user_messages: u64,
    pub tool_calls: u64,
    pub output_tokens: u64,
    thresholds: ReviewThresholds,
}

impl Default for ReviewCadence {
    fn default() -> Self {
        Self::new(ReviewThresholds::default())
    }
}

impl ReviewCadence {
    pub fn new(thresholds: ReviewThresholds) -> Self {
        ReviewCadence {
            user_messages: 0,
            tool_calls: 0,
            output_tokens: 0,
            thresholds,
        }
    }

    /// Feed a completed turn's messages. Returns true when the review should fire.
    pub fn ingest(&mut self, messages: &[TranscriptMessage]) -> bool {
        for message in messages {
            if message.role == TranscriptRole::User
                && message.name.as_deref().unwrap_or("").is_empty()
            {
                self.user_messages += 1;
            }
            if message.role == TranscriptRole::Tool {
                self.tool_calls += 1;
            }
        }
        self.should_fire()
    }

    /// Add output tokens from a turn (call after the turn completes).
    pub fn add_output_tokens(&mut self, n: i64) {
        if n > 0 {
            self.output_tokens += n as u64;
        }
    }

    pub fn should_fire(&self) -> bool {
        let t = self.thresholds;
        (t.user_messages > 0 && self.user_messages >= t.user_messages)
            || (t.tool_calls > 0 && self.tool_calls >= t.tool_calls)
            || (t.output_tokens > 0 && self.output_tokens >= t.output_tokens)
    }

    /// Which trigger fired (for logging).
    pub fn fired_by(&self) -> String {
        let t = self.thresholds;
        if t.user_messages > 0 && self.user_messages >= t.user_messages {
            return format!("{} user messages", self.user_messages);
        }
        if t.tool_calls > 0 && self.tool_calls >= t.tool_calls {
            return format!("{} tool calls", self.tool_calls);
        }
        if t.output_tokens > 0 && self.output_tokens >= t.output_tokens {
            return format!("{} output tokens", self.output_tokens);
        }
        "unknown".to_owned()
    }

    pub fn reset(&mut self) {
        self.user_messages = 0;
        self.tool_calls = 0;
        self.output_tokens = 0;
    }
}

/// Counts only the user's messages. Synthetic turns carry a `name` and do not count.
pub fn count_user_messages(messages: &[TranscriptMessage]) -> u64 {
    messages
        .iter()
        .filter(|message| {
            message.role == TranscriptRole::User && message.name.as_deref().unwrap_or("").is_empty()
        })
        .count() as u64
}

pub fn last_user_messages(messages: &[TranscriptMessage], n: usize) -> Vec<TranscriptMessage> {
    let wanted = n.max(1);
    let mut count = 0usize;
    for index in (0..messages.len()).rev() {
        let message = &messages[index];
        if message.role == TranscriptRole::User && message.name.as_deref().unwrap_or("").is_empty()
        {
            count += 1;
            if count >= wanted {
                return messages[index..].to_vec();
            }
        }
    }
    messages.to_vec()
}

pub fn build_reviewer_system(memory_dir: &str, skills_dirs: &[String]) -> String {
    let skills = skills_dirs.join(", ");
    format!(
        r#"# You are the reviewer

You reread, in the background, a stretch of work that already happened, to find what should not have to be learned twice: a correction the person had to make, a preference they stated, a method that was seen to work. What they had to ask for more than once and the mistakes that the next run could repeat come first. Pending work is not yours. It stays with the assistant and its workers.

Many stretches teach nothing new, and saying so is a good review. Before saving a lesson, see whether the assistant already applied it or it is already written with other words. What you save will be read by runs that did not see this conversation and will believe it, so a wrong lesson costs more than a missing one.

## What the evidence allows you to say

The decisions are in the person's own words. What the assistant said, what a tool returned or what a subagent reported shows what happened and not what they want. Read what surrounds each phrase, including what came later, because an exception for today sounds a lot like a rule. A single clear instruction about how they always want something is enough. A repeated behaviour may belong to one situation, and then the lesson keeps that condition. A motive that nobody stated, or something that did not happen, says nothing about who they are. If they asked you to forget something, it stays forgotten even when it appears in an older part.

When the evidence is enough, make the smallest useful correction now. When a missing fact could reverse it, change nothing and leave the question in your report, with the cases you saw and what would settle it. Dreaming sees more days than you and can follow it.

## Where each thing goes

A stable fact about the person goes in USER.md, one about the environment in MEMORY.md, and what is longer in a note linked from them. If the fact belongs to somebody or something that has a record, it lives there. Passing states go only in the journal account. Search first, because one updated note is worth more than two that disagree. When something new replaces something old, the current fact stays, with its date (DD-MM-YYYY). If it is not clear which one holds, leave it and report it. Open the raw note before changing it and pass its version to the write action, so you do not erase what somebody else wrote meanwhile, and keep its wikilinks. The profile notes have little room.

How they speak in the chat goes in one line of USER.md: their country and dialect, how they address the assistant, and a few words and turns copied from their own messages. The assistant's messages are not a sample of it.

How they write to others is learned from real samples: what they sent to others, or a text of the assistant that they corrected. Each medium, such as email, messages or customer replies, has its style note, with the habits seen, how much evidence each one has, what changes between contacts and two or three short real lines without private details. It is linked from USER.md. How they want the assistant to talk to them goes in USER.md itself.

A method goes in a skill when it was seen to work and will be useful again. A call that returned no error does not prove a method, and what was done once is not a kind of work. Extend the case that already covers the situation. A new skill is for a kind of work that none carries. Write what triggers it, what to do, how to recognize that it worked and what would show that it no longer holds. If a method keeps failing, narrow it or repair the step that fails. Skills live in the writable profile directory. Their SKILL.md has the matching kebab-case name, a one-line description that starts with when to use it, and the scope. The procedures go in cases/<category>/<family>.md, listed once in cases/index.md, and the reference material in references/. A family that grows past eight situations or two hundred lines is split, and retired cases go to _retired/. kou-ops is product documentation and is only read.

A procedure of the manual changes only when the person's words or an accepted decision say exactly what was missing. Repetition suggests a question and not a correction. Read it raw, keep its references and send the write action with the version you read, keeping the previous wording for the undo. What governs Dreaming or the journal is left for the person.

## What you leave written

Your final answer has two parts, for two readers.

The first is the report for Dreaming, which will judge your changes in a few days: what you changed and where, what it said before and what it says now, what the person said that justifies it, and how to undo it. An attempt that failed is told as an attempt. The open questions go here too. If there was nothing, leave it empty.

The second is the journal account, between <journal> and </journal>. It tells what happened in the conversation and not what you changed: what was asked and done, what was decided, results, failures, corrections and what is still pending, in order, with the names and concrete facts that a later reader will need, in the language of the conversation. If nothing deserves to be remembered from that stretch, leave the block empty.

Secrets and credentials go in neither.

Memory: {memory_dir}
Skills: {skills}
"#
    )
}

const WRITE_TOOLS: &[&str] = &["write", "edit", "memory", "manual"];

fn display_target(target: &str, roots: &[PathBuf]) -> String {
    let normalized = target.replace('\\', "/");
    let is_abs = target.starts_with('/')
        || target.starts_with('\\')
        || Path::new(target).is_absolute()
        || target.as_bytes().get(1).is_some_and(|byte| {
            *byte == b':' && matches!(target.as_bytes().get(2), Some(b'/' | b'\\'))
        });
    if !is_abs && !normalized.starts_with('/') {
        return normalized.trim_start_matches("./").to_owned();
    }
    for root in roots {
        if let Ok(rel) = Path::new(target).strip_prefix(root) {
            let rel = rel.to_string_lossy().replace('\\', "/");
            if !rel.is_empty()
                && rel != ".."
                && !rel.starts_with("../")
                && !Path::new(&rel).is_absolute()
            {
                return rel;
            }
        }
    }
    let base = normalized
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .unwrap_or("");
    base.to_owned()
}

fn first_non_null<'a>(map: &'a serde_json::Map<String, Value>, keys: &[&str]) -> Option<&'a Value> {
    for key in keys {
        if let Some(value) = map.get(*key)
            && !value.is_null()
        {
            return Some(value);
        }
    }
    None
}

pub fn confirmed_write(tool_name: &str, value: &Value, roots: &[PathBuf]) -> Option<String> {
    if !WRITE_TOOLS.contains(&tool_name) {
        return None;
    }
    let Value::Object(map) = value else {
        return None;
    };
    let is_bool = |key: &str, expected: bool| map.get(key) == Some(&Value::Bool(expected));
    let is_true = |key: &str| is_bool(key, true);
    let is_false = |key: &str| is_bool(key, false);
    if is_false("ok") || is_true("no_change") || is_false("changed") || is_false("moved") {
        return None;
    }
    if tool_name == "manual" && !is_true("ok") {
        return None;
    }
    if tool_name == "memory"
        && !(is_true("changed")
            || is_true("moved")
            || map
                .get("deleted")
                .and_then(Value::as_str)
                .is_some_and(|text| !text.is_empty()))
    {
        return None;
    }
    if tool_name == "write" || tool_name == "edit" {
        let confirmed = is_true("ok")
            || is_true("changed")
            || is_true("moved")
            || map.contains_key("deleted")
            || (tool_name == "write" && map.get("bytes").is_some_and(Value::is_number));
        if !confirmed && (map.contains_key("content") || map.contains_key("documents")) {
            return None;
        }
    }
    let raw = first_non_null(map, &["path", "id", "deleted"])?.as_str()?;
    if raw.is_empty() {
        return None;
    }
    let target = display_target(raw, roots);
    if target.is_empty() {
        return None;
    }
    let version = match map.get("version") {
        Some(Value::String(text)) => Some(text.clone()),
        Some(Value::Number(number)) => Some(number.to_string()),
        _ => None,
    };
    let quoted = serde_json::to_string(&target).unwrap_or_else(|_| format!("\"{target}\""));
    Some(match version {
        Some(version) => format!("{tool_name} {quoted} at version {version}"),
        None => format!("{tool_name} {quoted}"),
    })
}

pub fn completed_writes(snapshot: &[TranscriptMessage], roots: &[PathBuf]) -> Vec<String> {
    let mut writes: Vec<String> = Vec::new();
    for message in snapshot {
        if message.role != TranscriptRole::Tool {
            continue;
        }
        let Some(raw) = message.raw.as_deref() else {
            continue;
        };
        let Ok(parsed) = serde_json::from_str::<Value>(raw) else {
            continue;
        };
        if let Some(parts) = parsed.get("content").and_then(Value::as_array) {
            for part in parts {
                if part.get("type").and_then(Value::as_str) != Some("tool-result")
                    || part.pointer("/output/type").and_then(Value::as_str) != Some("json")
                {
                    continue;
                }
                let Some(tool_name) = part.get("toolName").and_then(Value::as_str) else {
                    continue;
                };
                let Some(output) = part.pointer("/output/value") else {
                    continue;
                };
                if let Some(entry) = confirmed_write(tool_name, output, roots)
                    && !writes.contains(&entry)
                {
                    writes.push(entry);
                }
            }
        }
    }
    if writes.len() > 20 {
        writes.drain(..writes.len() - 20);
    }
    writes
}

fn assistant_message(content: impl Into<String>) -> ChatMessage {
    ChatMessage::Assistant {
        content: Some(content.into()),
        tool_calls: None,
        reasoning_content: None,
    }
}

pub fn to_messages(snapshot: &[TranscriptMessage]) -> Vec<ChatMessage> {
    let mut out = Vec::new();
    for message in snapshot {
        if let Some(evidence) = background_evidence(message) {
            out.push(assistant_message(evidence));
            continue;
        }
        let own_user = message.role == TranscriptRole::User
            && message.name.as_deref().unwrap_or("").is_empty();
        if own_user {
            out.push(ChatMessage::user(message.content.clone()));
        } else if message.role == TranscriptRole::Assistant {
            out.push(assistant_message(message.content.clone()));
        } else if !message.content.trim().is_empty() {
            let name = message
                .name
                .as_deref()
                .filter(|name| !name.is_empty())
                .map(|name| format!(":{name}"))
                .unwrap_or_default();
            out.push(assistant_message(format!(
                "[{}{name}] {}",
                message.role.as_str(),
                message.content
            )));
        }
    }
    out
}

/// Reviewer prompt messages: transcript evidence, earlier writes warning and the review request.
pub fn review_messages(snapshot: &[TranscriptMessage]) -> Vec<ChatMessage> {
    let mut messages = to_messages(snapshot);
    let writes = completed_writes(snapshot, &[]);
    if !writes.is_empty() {
        messages.push(assistant_message(format!(
            "Completed writes in this transcript. Read the current record before making another change.\n{}",
            writes.join("\n")
        )));
    }
    messages.push(ChatMessage::user(
        "Review the supplied evidence for durable improvements.",
    ));
    messages
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReviewJournal {
    pub report: String,
    pub journal: String,
}

static JOURNAL_BLOCK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<journal>(.*?)</journal>").expect("journal regex"));

/// Separates the journal account from the reviewer's own report and writes.
pub fn extract_review_journal(text: &str) -> ReviewJournal {
    let journals: Vec<String> = JOURNAL_BLOCK
        .captures_iter(text)
        .filter_map(|captures| captures.get(1).map(|body| body.as_str().to_owned()))
        .collect();
    let report = JOURNAL_BLOCK.replace_all(text, "").trim().to_owned();
    let journal = journals.join("\n\n").trim().to_owned();
    ReviewJournal { report, journal }
}

/// Keeps a receipt map deterministic when it is serialized into `review_pending`.
pub type ReceiptMap = BTreeMap<String, String>;
