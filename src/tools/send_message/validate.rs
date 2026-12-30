use std::fs;
use std::path::Path;

use serde_json::Value;

use super::runtime::input_schema;
use super::{
    DeliveryBubble, MAX_ATTACHMENT_BYTES, MAX_MESSAGE_CHARS, SILENT_TOKEN, ValidDelivery,
    ValidationFailure, extract_media, fail, fail_at, is_silent_text,
};
use crate::tools::schema_check::normalize_input;

const MAX_BUBBLES: usize = 4;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

fn attachment_error(path: &str) -> Option<&'static str> {
    if !Path::new(path).is_absolute() {
        return Some("path must be absolute");
    }
    let metadata = match fs::metadata(path) {
        Ok(metadata) => metadata,
        Err(_) => return Some("file is missing or unreadable"),
    };
    if !metadata.is_file() || metadata.len() == 0 {
        return Some("path must point to a non-empty file");
    }
    if metadata.len() > MAX_ATTACHMENT_BYTES {
        return Some("file exceeds 50 MB");
    }
    if fs::File::open(path).is_err() {
        return Some("file is missing or unreadable");
    }
    None
}

fn parse_message_id(value: Option<&Value>) -> Option<u64> {
    let id = match value {
        Some(Value::String(text)) => {
            if text.is_empty() || !text.bytes().all(|byte| byte.is_ascii_digit()) {
                return None;
            }
            text.parse::<u64>().ok()?
        }
        Some(Value::Number(number)) => number.as_u64()?,
        _ => return None,
    };
    (id > 0 && id <= MAX_SAFE_INTEGER).then_some(id)
}

fn optional_string(
    object: &serde_json::Map<String, Value>,
    key: &str,
    min: usize,
    max: usize,
) -> Result<Option<String>, ValidationFailure> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => {
            let chars = value.chars().count();
            if chars < min || chars > max {
                return Err(ValidationFailure {
                    reason: format!("{key} must have {min} to {max} characters"),
                    index: if key == "text" { Some(0) } else { None },
                });
            }
            Ok(Some(value.clone()))
        }
        Some(_) => Err(ValidationFailure {
            reason: format!("{key} must be a string"),
            index: if key == "text" { Some(0) } else { None },
        }),
    }
}

struct RawBubble {
    text: Option<String>,
    media: Vec<String>,
}

fn parse_bubbles(
    object: &serde_json::Map<String, Value>,
) -> Result<Vec<RawBubble>, ValidationFailure> {
    let Some(value) = object.get("bubbles") else {
        return Ok(Vec::new());
    };
    if value.is_null() {
        return Ok(Vec::new());
    }
    let Some(items) = value.as_array() else {
        return Err(fail("bubbles must be an array"));
    };
    if items.is_empty() || items.len() > MAX_BUBBLES {
        return Err(fail(format!(
            "bubbles must hold 1 to {MAX_BUBBLES} messages"
        )));
    }
    let mut bubbles = Vec::with_capacity(items.len());
    for (index, item) in items.iter().enumerate() {
        let Some(bubble) = item.as_object() else {
            return Err(fail_at(index, "bubble must be an object"));
        };
        let text = match bubble.get("text") {
            None | Some(Value::Null) => None,
            Some(Value::String(value)) => {
                let chars = value.chars().count();
                if chars == 0 || chars > MAX_MESSAGE_CHARS {
                    return Err(fail_at(
                        index,
                        format!("text must have 1 to {MAX_MESSAGE_CHARS} characters"),
                    ));
                }
                Some(value.clone())
            }
            Some(_) => return Err(fail_at(index, "text must be a string")),
        };
        let media = match bubble.get("media") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(items)) => {
                let mut paths = Vec::with_capacity(items.len());
                for item in items {
                    let Some(path) = item.as_str() else {
                        return Err(fail_at(index, "media must be an array of strings"));
                    };
                    paths.push(path.to_owned());
                }
                paths
            }
            Some(_) => return Err(fail_at(index, "media must be an array of strings")),
        };
        bubbles.push(RawBubble { text, media });
    }
    Ok(bubbles)
}

fn is_pictographic(character: char) -> bool {
    let code = character as u32;
    matches!(
        code,
        0x00A9
            | 0x00AE
            | 0x203C
            | 0x2049
            | 0x2122
            | 0x2139
            | 0x2300..=0x23FF
            | 0x2600..=0x27BF
            | 0x2B00..=0x2BFF
            | 0x3030
            | 0x303D
            | 0x3297
            | 0x3299
            | 0x1F000..=0x1FAFF
    )
}

fn is_regional_indicator(character: char) -> bool {
    matches!(character as u32, 0x1F1E6..=0x1F1FF)
}

fn is_modifier(character: char) -> bool {
    matches!(
        character as u32,
        0xFE0E | 0xFE0F | 0x20E3 | 0x1F3FB..=0x1F3FF
    )
}

fn is_single_emoji(value: &str) -> bool {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 32 {
        return false;
    }
    if trimmed.chars().any(char::is_whitespace) || !trimmed.chars().any(is_pictographic) {
        return false;
    }
    let chars: Vec<char> = trimmed.chars().collect();
    let mut clusters = 0;
    let mut index = 0;
    while index < chars.len() {
        let character = chars[index];
        if is_modifier(character) || character == '\u{200D}' {
            index += 1;
            continue;
        }
        clusters += 1;
        if is_regional_indicator(character)
            && chars
                .get(index + 1)
                .is_some_and(|next| is_regional_indicator(*next))
        {
            index += 2;
            continue;
        }
        index += 1;
        while index < chars.len() && (is_modifier(chars[index]) || chars[index] == '\u{200D}') {
            if chars[index] == '\u{200D}' && index + 1 < chars.len() {
                index += 2;
                continue;
            }
            index += 1;
        }
    }
    clusters == 1
}

fn validate_bubbles(
    input: &serde_json::Map<String, Value>,
    kind: &str,
    reply_to: Option<u64>,
) -> Result<ValidDelivery, ValidationFailure> {
    let bubbles = parse_bubbles(input)?;
    let text_field = optional_string(input, "text", 1, MAX_MESSAGE_CHARS)?;
    let legacy = bubbles.is_empty();
    let source = if legacy {
        vec![RawBubble {
            text: text_field,
            media: Vec::new(),
        }]
    } else {
        if text_field.is_some() {
            return Err(fail("Pass bubbles or legacy text, not both."));
        }
        bubbles
    };
    let bubble_count = source.len();
    let mut validated = Vec::with_capacity(bubble_count);
    for (index, bubble) in source.into_iter().enumerate() {
        let has_text_field = bubble.text.is_some();
        let raw = bubble.text.unwrap_or_default();
        let (cleaned, paths) = if legacy {
            extract_media(&raw)
        } else {
            (raw.clone(), bubble.media)
        };
        if has_text_field && raw.trim().is_empty() {
            return Err(fail_at(
                index,
                "Text must contain a non-whitespace character.",
            ));
        }
        let silent = if legacy {
            is_silent_text(&raw)
        } else {
            cleaned.trim() == SILENT_TOKEN
        };
        if silent {
            if kind == "message" && bubble_count == 1 && paths.is_empty() {
                return Ok(ValidDelivery::Silent);
            }
            return Err(fail_at(
                index,
                "[SILENT] must be the only bubble and cannot carry media.",
            ));
        }
        if cleaned.trim().is_empty() && paths.is_empty() {
            return Err(fail_at(index, "A bubble needs text or a file."));
        }
        for (file_index, path) in paths.iter().enumerate() {
            if let Some(reason) = attachment_error(path) {
                return Err(fail_at(index, format!("File {file_index}: {reason}.")));
            }
        }
        let text = if legacy && !paths.is_empty() {
            cleaned.trim().to_owned()
        } else {
            cleaned
        };
        validated.push(DeliveryBubble { text, media: paths });
    }
    Ok(ValidDelivery::Bubbles {
        bubbles: validated,
        reply_to,
    })
}

/// Answers with the first thing that does not fit the tool's schema and the bubble it is in.
fn check_shape(input: &Value) -> Result<(), ValidationFailure> {
    let Err(issues) = normalize_input(&input_schema(false), input) else {
        return Ok(());
    };
    let issue = issues.first().unwrap_or(&Value::Null);
    let path = &issue["path"];
    let index = path[1]
        .as_u64()
        .map(|index| index as usize)
        .or_else(|| (path[0] == "text").then_some(0));
    Err(ValidationFailure {
        reason: issue["message"].as_str().unwrap_or_default().to_owned(),
        index,
    })
}

pub fn validate_delivery(
    raw: &Value,
    _data_dir: &Path,
) -> Result<ValidDelivery, ValidationFailure> {
    let Some(input) = raw.as_object() else {
        return Err(fail("kind must be 'message', 'reply' or 'react'."));
    };
    let Some(kind) = input.get("kind").and_then(Value::as_str) else {
        return Err(fail("kind must be 'message', 'reply' or 'react'."));
    };
    if !matches!(kind, "message" | "reply" | "react") {
        return Err(fail("kind must be 'message', 'reply' or 'react'."));
    }
    let mut checked = input.clone();
    if kind == "message" {
        checked.remove("replyTo");
    }
    check_shape(&Value::Object(checked))?;
    let _ = optional_string(input, "context", 0, 2000)?;
    let reply_to = if kind == "message" {
        None
    } else {
        match parse_message_id(input.get("replyTo")) {
            Some(id) => Some(id),
            None => {
                return Err(fail("replyTo (message id) is required for reply or react."));
            }
        }
    };
    if kind == "react" {
        let emoji = match input.get("emoji") {
            None | Some(Value::Null) => None,
            Some(Value::String(value)) => {
                let trimmed = value.trim();
                let chars = trimmed.chars().count();
                if chars == 0 || chars > 32 {
                    return Err(fail("emoji must have 1 to 32 characters"));
                }
                Some(trimmed.to_owned())
            }
            Some(_) => return Err(fail("emoji must be a string")),
        };
        let Some(emoji) = emoji else {
            return Err(fail("A reaction needs one emoji."));
        };
        if !is_single_emoji(&emoji) {
            return Err(fail("A reaction needs one emoji."));
        }
        if optional_string(input, "text", 1, MAX_MESSAGE_CHARS)?.is_some()
            || input.get("bubbles").is_some_and(|value| !value.is_null())
        {
            return Err(fail("A reaction cannot include message text or bubbles."));
        }
        return Ok(ValidDelivery::Emoji {
            emoji,
            reply_to: reply_to.expect("replyTo checked above"),
        });
    }
    validate_bubbles(input, kind, reply_to)
}
