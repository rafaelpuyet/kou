//! Generic decision tool available inside codemode `run`, never registered natively.
use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::{Value, json};

use crate::llm::decision_model::{DecisionAnswer, DecisionRequest};

use super::context::{GateContext, gated_value};
use super::registry::{Tool, ToolError, ToolOutput};

pub trait Classifier: Send + Sync {
    fn classify<'a>(
        &'a self,
        request: &'a DecisionRequest,
    ) -> BoxFuture<'a, Result<DecisionAnswer, String>>;
}

pub struct FnClassifier<F>(pub F);

impl<F> Classifier for FnClassifier<F>
where
    F: for<'a> Fn(&'a DecisionRequest) -> BoxFuture<'a, Result<DecisionAnswer, String>>
        + Send
        + Sync,
{
    fn classify<'a>(
        &'a self,
        request: &'a DecisionRequest,
    ) -> BoxFuture<'a, Result<DecisionAnswer, String>> {
        (self.0)(request)
    }
}

pub struct ClassifyTool {
    pub gate: GateContext,
    pub classifier: Arc<dyn Classifier>,
}

impl ClassifyTool {
    pub fn new(gate: GateContext, classifier: Arc<dyn Classifier>) -> Self {
        ClassifyTool { gate, classifier }
    }
}

impl Tool for ClassifyTool {
    fn name(&self) -> &str {
        "classify"
    }

    fn description(&self) -> String {
        "Classifies or scores a piece of text with the configured decision model. `state` is the text to classify; `questions` maps each answer id to its question definition (binary, choice or score questions). Returns `{ model, answers }` keyed by the same question ids."
            .to_owned()
    }

    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "state": {"type": "string", "description": "Text to classify or evaluate"},
                "questions": {
                    "type": "object",
                    "additionalProperties": true,
                    "description": "Question id to question definition"
                }
            },
            "required": ["state", "questions"]
        })
    }

    fn gates_itself(&self) -> bool {
        true
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let Some(object) = args.as_object() else {
                return Err(ToolError::Failed(
                    "classify arguments must be an object".to_owned(),
                ));
            };
            let Some(state) = object.get("state").and_then(Value::as_str) else {
                return Err(ToolError::Failed("state must be a string".to_owned()));
            };
            let Some(questions) = object.get("questions").filter(|value| value.is_object()) else {
                return Err(ToolError::Failed("questions must be an object".to_owned()));
            };
            let request = DecisionRequest {
                state: state.to_owned(),
                questions: questions.clone(),
            };
            let classifier = self.classifier.clone();
            let value = gated_value("classify", &self.gate, &args, || async move {
                let answer = classifier
                    .classify(&request)
                    .await
                    .map_err(ToolError::Failed)?;
                Ok(json!({
                    "model": answer.model,
                    "answers": Value::Object(answer.answers),
                }))
            })
            .await?;
            Ok(ToolOutput::text(value.to_string()))
        })
    }
}
