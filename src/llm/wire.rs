//! Provider wire bodies for the chat-completions and responses dialects. Media parts keep the
//! order of the original request so consecutive calls share their cached prefix.
use serde_json::{Map, Value, json};

use super::messages::{
    ChatMessage, ContentPart, FileData, ImageUrl, ModelRequest, ToolCall, UserContent,
};
use super::provider_kind::ProviderKind;
use super::tool_output::ToolResultOutput;

pub fn chat_completions_body(
    request: &ModelRequest,
    kind: ProviderKind,
) -> Result<Vec<u8>, String> {
    let messages: Vec<Value> = request
        .messages
        .iter()
        .map(|message| chat_message(message, kind))
        .collect::<Result<_, _>>()?;
    let mut body = Map::new();
    body.insert("model".to_owned(), Value::String(request.model.clone()));
    body.insert("messages".to_owned(), Value::Array(messages));
    body.insert("stream".to_owned(), Value::Bool(true));
    if let Some(tools) = &request.tools
        && !tools.is_empty()
    {
        body.insert(
            "tools".to_owned(),
            serde_json::to_value(tools).map_err(|error| error.to_string())?,
        );
    }
    insert_scalars(&mut body, request);
    body.insert("stream_options".to_owned(), json!({"include_usage": true}));
    serde_json::to_vec(&Value::Object(body)).map_err(|error| error.to_string())
}

fn insert_scalars(body: &mut Map<String, Value>, request: &ModelRequest) {
    if body.contains_key("tools") {
        let choice = request.tool_choice.as_deref().unwrap_or("auto");
        body.insert("tool_choice".to_owned(), json!(choice));
    }
    if let Some(temperature) = request.temperature {
        body.insert("temperature".to_owned(), json!(temperature));
    }
    if let Some(max_tokens) = request.max_tokens {
        body.insert("max_tokens".to_owned(), json!(max_tokens));
    }
    if let Some(effort) = &request.reasoning_effort {
        body.insert("reasoning_effort".to_owned(), Value::String(effort.clone()));
    }
    if let Some(store) = request.store {
        body.insert("store".to_owned(), Value::Bool(store));
    }
}

fn chat_message(message: &ChatMessage, kind: ProviderKind) -> Result<Value, String> {
    let mut object = Map::new();
    match message {
        ChatMessage::System { content } => {
            object.insert("role".to_owned(), json!("system"));
            object.insert("content".to_owned(), Value::String(content.clone()));
        }
        ChatMessage::User { content } => {
            object.insert("role".to_owned(), json!("user"));
            let value = match content {
                UserContent::Text(text) => Value::String(text.clone()),
                UserContent::Parts(parts) => {
                    if let [ContentPart::Text { text }] = parts.as_slice() {
                        Value::String(text.clone())
                    } else {
                        Value::Array(
                            parts
                                .iter()
                                .enumerate()
                                .map(|(index, part)| chat_part(part, kind, index))
                                .collect::<Result<_, _>>()?,
                        )
                    }
                }
            };
            object.insert("content".to_owned(), value);
        }
        ChatMessage::Assistant {
            content,
            tool_calls,
            reasoning_content,
        } => {
            object.insert("role".to_owned(), json!("assistant"));
            let calls = tool_calls.as_ref().filter(|calls| !calls.is_empty());
            let text = content.clone().unwrap_or_default();
            let content_value = if calls.is_some() && text.is_empty() {
                Value::Null
            } else {
                Value::String(text)
            };
            object.insert("content".to_owned(), content_value);
            if let Some(reasoning) = reasoning_content {
                object.insert(
                    "reasoning_content".to_owned(),
                    Value::String(reasoning.clone()),
                );
            }
            if let Some(calls) = calls {
                object.insert(
                    "tool_calls".to_owned(),
                    Value::Array(calls.iter().map(chat_tool_call).collect()),
                );
            }
        }
        ChatMessage::Tool {
            content,
            tool_call_id,
        } => {
            let output = ToolResultOutput::from_content(content);
            chat_tool_message(&mut object, tool_call_id, &output, kind)?;
        }
        ChatMessage::ToolResult {
            tool_call_id,
            output,
            ..
        } => {
            chat_tool_message(&mut object, tool_call_id, output, kind)?;
        }
    }
    Ok(Value::Object(object))
}

fn chat_tool_call(call: &ToolCall) -> Value {
    let mut function = Map::new();
    function.insert("name".to_owned(), Value::String(call.function.name.clone()));
    function.insert(
        "arguments".to_owned(),
        Value::String(call.function.sendable_arguments().to_owned()),
    );
    let mut object = Map::new();
    object.insert("id".to_owned(), Value::String(call.id.clone()));
    object.insert("type".to_owned(), Value::String(call.kind.clone()));
    object.insert("function".to_owned(), Value::Object(function));
    Value::Object(object)
}

fn chat_tool_message(
    object: &mut Map<String, Value>,
    tool_call_id: &str,
    output: &ToolResultOutput,
    kind: ProviderKind,
) -> Result<(), String> {
    object.insert("role".to_owned(), json!("tool"));
    object.insert(
        "tool_call_id".to_owned(),
        Value::String(tool_call_id.to_owned()),
    );
    let content = match output {
        ToolResultOutput::Content { value } => match kind {
            ProviderKind::Openai => Value::String(openai_content_string(value)),
            _ => Value::Array(
                value
                    .iter()
                    .enumerate()
                    .map(|(index, part)| chat_part(part, kind, index))
                    .collect::<Result<_, _>>()?,
            ),
        },
        other => Value::String(other.output_text()),
    };
    object.insert("content".to_owned(), content);
    Ok(())
}

fn chat_part(part: &ContentPart, kind: ProviderKind, index: usize) -> Result<Value, String> {
    match part {
        ContentPart::Text { text } => Ok(json!({"type": "text", "text": text})),
        ContentPart::ImageUrl { image_url } => Ok(json!({
            "type": "image_url",
            "image_url": image_url_value(image_url),
        })),
        ContentPart::File {
            media_type,
            filename,
            data,
        } => chat_file_part(media_type, filename.as_deref(), data, kind, index),
    }
}

fn image_url_value(image_url: &ImageUrl) -> Value {
    let mut object = Map::new();
    object.insert("url".to_owned(), Value::String(image_url.url.clone()));
    if let Some(detail) = &image_url.detail {
        object.insert("detail".to_owned(), Value::String(detail.clone()));
    }
    Value::Object(object)
}

pub(super) fn data_url(media_type: &str, data: &FileData) -> String {
    let raw = data.base64.trim();
    if raw.starts_with("data:") {
        raw.to_owned()
    } else {
        format!("data:{media_type};base64,{raw}")
    }
}

fn chat_file_part(
    media_type: &str,
    filename: Option<&str>,
    data: &FileData,
    kind: ProviderKind,
    index: usize,
) -> Result<Value, String> {
    let top = media_type
        .split(';')
        .next()
        .unwrap_or(media_type)
        .split('/')
        .next()
        .unwrap_or("");
    let raw = data.base64.trim();
    let b64 = if raw.starts_with("data:") {
        raw.split_once(',').map(|(_, value)| value).unwrap_or(raw)
    } else {
        raw
    };
    if top == "image" {
        return Ok(json!({
            "type": "image_url",
            "image_url": {"url": data_url(media_type, data)},
        }));
    }
    if top == "video" && kind == ProviderKind::OpenaiCompatible {
        return Ok(json!({
            "type": "video_url",
            "video_url": {"url": data_url(media_type, data)},
        }));
    }
    if top == "audio" {
        let format = match media_type {
            "audio/wav" | "audio/x-wav" => "wav",
            "audio/mp3" | "audio/mpeg" => "mp3",
            other => {
                return Err(format!(
                    "Unsupported functionality: audio media type {other}"
                ));
            }
        };
        return Ok(json!({
            "type": "input_audio",
            "input_audio": {"data": b64, "format": format},
        }));
    }
    let full = media_type.split(';').next().unwrap_or(media_type).trim();
    if full == "application/pdf" {
        let default_name = if kind == ProviderKind::OpenaiCompatible {
            "document.pdf".to_owned()
        } else {
            format!("part-{index}.pdf")
        };
        return Ok(json!({
            "type": "file",
            "file": {
                "filename": filename.map(str::to_owned).unwrap_or(default_name),
                "file_data": format!("data:application/pdf;base64,{b64}"),
            },
        }));
    }
    if top == "text" {
        let bytes = data.decode().unwrap_or_default();
        let text = String::from_utf8_lossy(&bytes).into_owned();
        return Ok(json!({"type": "text", "text": text}));
    }
    Err(format!(
        "Unsupported functionality: file media type {media_type}"
    ))
}

/// OpenAI's chat client serializes structured tool content to a JSON string of the semantic
/// parts, with byte arrays as numeric-key objects.
fn openai_content_string(parts: &[ContentPart]) -> String {
    let mut out = String::from("[");
    for (index, part) in parts.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        match part {
            ContentPart::Text { text } => {
                out.push_str("{\"type\":\"text\",\"text\":");
                out.push_str(&json_string(text));
                out.push('}');
            }
            ContentPart::File {
                media_type,
                filename,
                data,
            } => {
                out.push_str("{\"type\":\"file\",\"mediaType\":");
                out.push_str(&json_string(media_type));
                if let Some(filename) = filename {
                    out.push_str(",\"filename\":");
                    out.push_str(&json_string(filename));
                }
                out.push_str(",\"data\":{\"type\":\"data\",\"data\":{");
                let bytes = data.decode().unwrap_or_default();
                for (number, byte) in bytes.iter().enumerate() {
                    if number > 0 {
                        out.push(',');
                    }
                    out.push('"');
                    out.push_str(&number.to_string());
                    out.push_str("\":");
                    out.push_str(&byte.to_string());
                }
                out.push_str("}}}");
            }
            ContentPart::ImageUrl { image_url } => {
                out.push_str("{\"type\":\"image_url\",\"image_url\":");
                out.push_str(&json_string(&image_url.url));
                out.push('}');
            }
        }
    }
    out.push(']');
    out
}

fn json_string(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_owned())
}

pub use super::wire_responses::responses_body;
