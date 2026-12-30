//! The OpenAI Responses request body, including media parts and structured tool results.
use serde_json::{Map, Value, json};

use super::messages::{ChatMessage, ContentPart, ModelRequest, ToolDefinition, UserContent};
use super::tool_output::ToolResultOutput;
use super::wire::data_url;

pub fn responses_body(request: &ModelRequest) -> Result<Vec<u8>, String> {
    let mut instructions = Vec::new();
    let mut input = Vec::new();
    for message in &request.messages {
        match message {
            ChatMessage::System { content } => instructions.push(content.as_str()),
            ChatMessage::User { content } => input.push(responses_user_input(content)?),
            ChatMessage::Assistant {
                content,
                tool_calls,
                ..
            } => {
                if let Some(text) = content
                    && !text.is_empty()
                {
                    input.push(json!({"role": "assistant", "content": text}));
                }
                if let Some(calls) = tool_calls {
                    for call in calls {
                        input.push(json!({
                            "type": "function_call",
                            "call_id": call.id,
                            "name": call.function.name,
                            "arguments": call.function.sendable_arguments(),
                        }));
                    }
                }
            }
            ChatMessage::Tool {
                content,
                tool_call_id,
            } => {
                let output = ToolResultOutput::from_content(content);
                input.push(responses_tool_output(tool_call_id, &output)?);
            }
            ChatMessage::ToolResult {
                tool_call_id,
                output,
                ..
            } => input.push(responses_tool_output(tool_call_id, output)?),
        }
    }
    let mut body = Map::new();
    body.insert("model".to_owned(), Value::String(request.model.clone()));
    body.insert("input".to_owned(), Value::Array(input));
    body.insert("stream".to_owned(), Value::Bool(true));
    body.insert("store".to_owned(), Value::Bool(false));
    let instructions = instructions.join("\n\n");
    if !instructions.trim().is_empty() {
        body.insert("instructions".to_owned(), Value::String(instructions));
    }
    if let Some(tools) = &request.tools {
        let tools: Vec<Value> = tools.iter().map(response_tool).collect();
        if !tools.is_empty() {
            body.insert("tools".to_owned(), Value::Array(tools));
        }
    }
    if let Some(tool_choice) = &request.tool_choice {
        body.insert("tool_choice".to_owned(), json!(tool_choice));
    }
    if let Some(temperature) = request.temperature {
        body.insert("temperature".to_owned(), json!(temperature));
    }
    if let Some(max_tokens) = request.max_tokens {
        body.insert("max_output_tokens".to_owned(), json!(max_tokens));
    }
    if let Some(effort) = &request.reasoning_effort {
        body.insert("reasoning".to_owned(), json!({"effort": effort}));
    }
    serde_json::to_vec(&Value::Object(body)).map_err(|error| error.to_string())
}

fn response_tool(tool: &ToolDefinition) -> Value {
    let mut object = Map::new();
    object.insert("type".to_owned(), json!("function"));
    object.insert("name".to_owned(), json!(tool.function.name));
    if let Some(description) = &tool.function.description {
        object.insert("description".to_owned(), json!(description));
    }
    object.insert("parameters".to_owned(), tool.function.parameters.clone());
    Value::Object(object)
}

fn responses_user_input(content: &UserContent) -> Result<Value, String> {
    match content {
        UserContent::Text(text) => Ok(json!({"role": "user", "content": text})),
        UserContent::Parts(parts) => {
            let parts: Vec<Value> = parts
                .iter()
                .enumerate()
                .map(|(index, part)| responses_user_part(part, index))
                .collect::<Result<_, _>>()?;
            Ok(json!({"role": "user", "content": parts}))
        }
    }
}

fn responses_user_part(part: &ContentPart, index: usize) -> Result<Value, String> {
    Ok(match part {
        ContentPart::Text { text } => json!({"type": "input_text", "text": text}),
        ContentPart::ImageUrl { image_url } => {
            let mut object = Map::new();
            object.insert("type".to_owned(), json!("input_image"));
            object.insert("image_url".to_owned(), json!(image_url.url));
            if let Some(detail) = &image_url.detail {
                object.insert("detail".to_owned(), json!(detail));
            }
            Value::Object(object)
        }
        ContentPart::File {
            media_type,
            filename,
            data,
        } => {
            let full = media_type.split(';').next().unwrap_or(media_type).trim();
            let top = full.split('/').next().unwrap_or("");
            if top == "image" {
                return Ok(json!({
                    "type": "input_image",
                    "image_url": data_url(media_type, data),
                }));
            }
            if full != "application/pdf" {
                return Err(format!(
                    "Unsupported functionality: file part media type {full}"
                ));
            }
            json!({
                "type": "input_file",
                "filename": filename.clone().unwrap_or_else(|| format!("part-{index}.pdf")),
                "file_data": data_url(media_type, data),
            })
        }
    })
}

fn responses_tool_output(tool_call_id: &str, output: &ToolResultOutput) -> Result<Value, String> {
    let value = match output {
        ToolResultOutput::Content { value } => Value::Array(
            value
                .iter()
                .map(|part| match part {
                    ContentPart::Text { text } => json!({"type": "input_text", "text": text}),
                    ContentPart::ImageUrl { image_url } => {
                        json!({"type": "input_image", "image_url": image_url.url})
                    }
                    ContentPart::File {
                        media_type,
                        filename,
                        data,
                    } => {
                        let top = media_type
                            .split(';')
                            .next()
                            .unwrap_or(media_type)
                            .split('/')
                            .next()
                            .unwrap_or("");
                        if top == "image" {
                            json!({
                                "type": "input_image",
                                "image_url": data_url(media_type, data),
                            })
                        } else {
                            json!({
                                "type": "input_file",
                                "filename": filename.clone().unwrap_or_else(|| "data".to_owned()),
                                "file_data": data_url(media_type, data),
                            })
                        }
                    }
                })
                .collect(),
        ),
        other => Value::String(other.output_text()),
    };
    Ok(json!({
        "type": "function_call_output",
        "call_id": tool_call_id,
        "output": value,
    }))
}
