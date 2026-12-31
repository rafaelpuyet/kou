//! The result of one tool as the model receives it, before a transport turns it into wire JSON.
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::messages::ContentPart;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum ToolResultOutput {
    Text {
        value: String,
    },
    Json {
        value: Value,
    },
    ErrorText {
        value: String,
    },
    ErrorJson {
        value: Value,
    },
    ExecutionDenied {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    Content {
        value: Vec<ContentPart>,
    },
}

impl ToolResultOutput {
    /// A tool that returned serialized JSON produces a JSON result; anything else is text.
    pub fn from_content(content: &str) -> Self {
        match serde_json::from_str::<Value>(content) {
            Ok(value) => ToolResultOutput::Json { value },
            Err(_) => ToolResultOutput::Text {
                value: content.to_owned(),
            },
        }
    }

    pub fn is_failure(&self) -> bool {
        matches!(
            self,
            ToolResultOutput::ErrorText { .. }
                | ToolResultOutput::ErrorJson { .. }
                | ToolResultOutput::ExecutionDenied { .. }
        )
    }

    /// The plain text a non-content result hands to a model that cannot see structured parts.
    pub fn output_text(&self) -> String {
        match self {
            ToolResultOutput::Text { value } | ToolResultOutput::ErrorText { value } => {
                value.clone()
            }
            ToolResultOutput::Json { value } | ToolResultOutput::ErrorJson { value } => {
                serde_json::to_string(value).unwrap_or_default()
            }
            ToolResultOutput::ExecutionDenied { reason } => reason
                .clone()
                .unwrap_or_else(|| "Tool call execution denied.".to_owned()),
            ToolResultOutput::Content { value } => value
                .iter()
                .filter_map(|part| match part {
                    ContentPart::Text { text } => Some(text.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join(" "),
        }
    }
}
