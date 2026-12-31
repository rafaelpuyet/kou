//! Tool call and progress rendering for the visible conversation.
use serde_json::Value;

use super::conversation::ConversationEntry;

pub(super) struct Row {
    pub(super) name: Option<String>,
    pub(super) role: String,
    pub(super) content: String,
    pub(super) at: String,
    pub(super) raw: Option<String>,
}

#[derive(Default)]
pub(super) struct Pending {
    pub(super) sent: bool,
}

pub(super) struct ToolCall {
    name: String,
    id: Option<String>,
    input: Option<Value>,
}

struct ToolPart {
    tool_name: String,
    tool_call_id: String,
    output: Option<Value>,
}

fn one_line(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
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
        return "\u{2026}".to_owned();
    }
    let mut cut = max - 1;
    if cut < chars.len()
        && chars[cut] != ' '
        && chars[cut - 1] != ' '
        && let Some(space) = chars[..cut].iter().rposition(|c| *c == ' ')
        && space > 0
    {
        cut = space;
    }
    let head: String = chars[..cut].iter().collect();
    format!("{}\u{2026}", head.trim_end())
}

fn parse_json(raw: Option<&str>) -> Option<Value> {
    let raw = raw?;
    serde_json::from_str::<Value>(raw).ok()
}

fn tool_parts(raw: Option<&str>, kind: &str) -> Vec<ToolPart> {
    let Some(Value::Array(content)) =
        parse_json(raw).and_then(|value| value.get("content").cloned())
    else {
        return Vec::new();
    };
    content
        .iter()
        .filter_map(|part| {
            let object = part.as_object()?;
            if object.get("type").and_then(Value::as_str) != Some(kind) {
                return None;
            }
            Some(ToolPart {
                tool_name: object
                    .get("toolName")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                tool_call_id: object
                    .get("toolCallId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                output: object.get("output").cloned(),
            })
        })
        .collect()
}

pub(super) fn structured_calls(row: &Row, text: &str) -> Vec<ToolCall> {
    if row.raw.is_some() {
        let Some(Value::Array(content)) =
            parse_json(row.raw.as_deref()).and_then(|value| value.get("content").cloned())
        else {
            return Vec::new();
        };
        return content
            .iter()
            .filter_map(|part| {
                let object = part.as_object()?;
                if object.get("type").and_then(Value::as_str) != Some("tool-call") {
                    return None;
                }
                Some(ToolCall {
                    name: object.get("toolName").and_then(Value::as_str)?.to_owned(),
                    id: object
                        .get("toolCallId")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    input: object.get("input").cloned(),
                })
            })
            .collect();
    }
    static MARKER: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"^\[tool:([^\]\s]+)\]$").expect("tool marker")
    });
    MARKER
        .captures(text)
        .and_then(|captures| captures.get(1))
        .map(|name| ToolCall {
            name: name.as_str().to_owned(),
            id: None,
            input: None,
        })
        .into_iter()
        .collect()
}

fn result_value(output: Option<Value>) -> Option<Value> {
    let value = output?;
    let object = value.as_object()?;
    if object.get("type").and_then(Value::as_str) == Some("json") {
        return object
            .get("value")
            .and_then(Value::as_object)
            .cloned()
            .map(Value::Object);
    }
    Some(value)
}

fn progress(tool: &str, result: Option<&Value>, at: &str) -> ConversationEntry {
    let value = result.and_then(|value| {
        ["command", "query", "path"].iter().find_map(|field| {
            value
                .get(*field)
                .and_then(Value::as_str)
                .filter(|text| !text.trim().is_empty())
        })
    });
    ConversationEntry::Progress {
        text: String::new(),
        tool: tool.to_owned(),
        detail: value.map(|value| clip_words(&one_line(value), 60)),
        at: at.to_owned(),
    }
}

pub(super) fn read_tool_step(
    calls: &[ToolCall],
    result: Option<&Row>,
    at: &str,
    pending: &mut Pending,
) -> Vec<ConversationEntry> {
    let parts = tool_parts(result.and_then(|row| row.raw.as_deref()), "tool-result");
    let flat = if calls.len() == 1 && result.is_some_and(|row| row.raw.is_none()) {
        result.and_then(|row| parse_json(Some(row.content.as_str())))
    } else {
        None
    };
    let mut entries = Vec::new();
    for call in calls {
        let output = flat.clone().or_else(|| {
            parts
                .iter()
                .find(|part| {
                    call.id.as_deref() == Some(part.tool_call_id.as_str())
                        && part.tool_name == call.name
                })
                .and_then(|part| part.output.clone())
        });
        let value = result_value(output);
        if call.name != "send_message" {
            entries.push(progress(&call.name, value.as_ref(), at));
            continue;
        }
        if value
            .as_ref()
            .and_then(|value| value.get("delivered"))
            .and_then(Value::as_bool)
            != Some(true)
        {
            continue;
        }
        let input = call.input.as_ref().and_then(Value::as_object);
        if let Some(Value::Array(bubbles)) = input.and_then(|input| input.get("bubbles")) {
            pending.sent = false;
            for bubble in bubbles {
                let bubble = bubble.as_object();
                let text = bubble
                    .and_then(|bubble| bubble.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let media: Vec<String> = bubble
                    .and_then(|bubble| bubble.get("media"))
                    .and_then(Value::as_array)
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(Value::as_str)
                            .map(str::to_owned)
                            .collect()
                    })
                    .unwrap_or_default();
                if text.is_empty() && media.is_empty() {
                    continue;
                }
                entries.push(ConversationEntry::Message {
                    text: text.to_owned(),
                    media: (!media.is_empty()).then_some(media),
                    at: at.to_owned(),
                    routine: None,
                });
            }
            continue;
        }
        let sent = input
            .and_then(|input| input.get("text"))
            .and_then(Value::as_str);
        if let Some(sent) = sent.filter(|text| !text.trim().is_empty()) {
            pending.sent = false;
            entries.push(ConversationEntry::Message {
                text: sent.trim().to_owned(),
                media: None,
                at: at.to_owned(),
                routine: None,
            });
        } else {
            pending.sent = true;
        }
    }
    entries
}
