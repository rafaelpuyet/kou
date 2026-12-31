//! UI tools: `clarify` asks one to five questions through an injected asker; `widget` shows a
//! designer-drawn inline widget through a per-run view target.
use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::{Value, json};

use super::ask_user::{AskQuestion, AskRef, NO_PERSON_NOTE, QuestionField};
use super::call::CLARIFY_IN_CALL;
use super::context::{GateContext, gated, gated_value};
use super::registry::{Tool, ToolError, ToolOutput};
use super::run_scope::{ViewFormat, ViewPayload, ViewRef, current_run_scope};

const OWN_CARD: &str = "<!--own-card-->";

fn count_chars(text: &str) -> usize {
    text.chars().count()
}

fn validate_clarify(args: &Value) -> Result<(Vec<QuestionField>, Option<AskQuestion>), ToolError> {
    let Some(object) = args.as_object() else {
        return Err(ToolError::Failed(
            "clarify arguments must be an object".to_owned(),
        ));
    };
    if object.keys().any(|key| key != "questions") {
        return Err(ToolError::Failed(
            "unrecognized key in clarify arguments".to_owned(),
        ));
    }
    let Some(items) = object.get("questions").and_then(Value::as_array) else {
        return Err(ToolError::Failed("questions must be an array".to_owned()));
    };
    if items.is_empty() || items.len() > 5 {
        return Err(ToolError::Failed(
            "questions must hold 1 to 5 entries".to_owned(),
        ));
    }
    let mut questions = Vec::with_capacity(items.len());
    for item in items {
        let Some(entry) = item.as_object() else {
            return Err(ToolError::Failed(
                "each question must be an object".to_owned(),
            ));
        };
        if entry
            .keys()
            .any(|key| key != "question" && key != "options")
        {
            return Err(ToolError::Failed(
                "unrecognized key in question entry".to_owned(),
            ));
        }
        let Some(question) = entry.get("question").and_then(Value::as_str) else {
            return Err(ToolError::Failed("question must be a string".to_owned()));
        };
        let question = question.trim();
        if question.is_empty() || count_chars(question) > 500 {
            return Err(ToolError::Failed(
                "question must have 1 to 500 characters".to_owned(),
            ));
        }
        let options = match entry.get("options") {
            None | Some(Value::Null) => None,
            Some(Value::Array(values)) => {
                if values.len() > 6 {
                    return Err(ToolError::Failed(
                        "options holds at most 6 entries".to_owned(),
                    ));
                }
                let mut out = Vec::with_capacity(values.len());
                for value in values {
                    let Some(option) = value.as_str() else {
                        return Err(ToolError::Failed("option must be a string".to_owned()));
                    };
                    let option = option.trim();
                    if option.is_empty() || count_chars(option) > 200 {
                        return Err(ToolError::Failed(
                            "option must have 1 to 200 characters".to_owned(),
                        ));
                    }
                    out.push(option.to_owned());
                }
                Some(out)
            }
            Some(_) => {
                return Err(ToolError::Failed("options must be an array".to_owned()));
            }
        };
        questions.push(QuestionField {
            question: question.to_owned(),
            options,
        });
    }
    let request = if questions.len() == 1 {
        None
    } else {
        let first = &questions[0];
        Some(AskQuestion {
            question: first.question.clone(),
            options: first.options.clone(),
            questions: Some(questions.clone()),
        })
    };
    Ok((questions, request))
}

pub struct ClarifyTool {
    pub gate: GateContext,
    pub ask_ref: Option<AskRef>,
}

impl ClarifyTool {
    pub fn new(gate: GateContext) -> Self {
        ClarifyTool {
            gate,
            ask_ref: None,
        }
    }

    pub fn with_ask_ref(mut self, ask_ref: AskRef) -> Self {
        self.ask_ref = Some(ask_ref);
        self
    }
}

impl Tool for ClarifyTool {
    fn name(&self) -> &str {
        "clarify"
    }

    fn description(&self) -> String {
        "Ask one to five questions together when only the user can provide the answers. One request per chat may be pending. Continue independent work, defer dependent actions until the answers arrive and finish the turn if nothing else remains."
            .to_owned()
    }

    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "questions": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": 5,
                    "items": {
                        "type": "object",
                        "additionalProperties": false,
                        "properties": {
                            "question": {"type": "string", "minLength": 1, "maxLength": 500},
                            "options": {
                                "type": "array",
                                "maxItems": 6,
                                "items": {"type": "string", "minLength": 1, "maxLength": 200}
                            }
                        },
                        "required": ["question"]
                    }
                }
            },
            "required": ["questions"]
        })
    }

    fn gates_itself(&self) -> bool {
        true
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let (questions, multi) = validate_clarify(&args)?;
            if current_run_scope()
                .and_then(|scope| scope.voice)
                .is_some_and(|voice| voice.live())
            {
                return Ok(ToolOutput::text(
                    json!({"ok": false, "error": CLARIFY_IN_CALL}).to_string(),
                ));
            }
            let ask = current_run_scope()
                .and_then(|scope| scope.ask_ref)
                .or_else(|| self.ask_ref.clone());
            let gate = self.gate.clone();
            let value = gated("clarify", &gate, &args, || async move {
                let first = &questions[0];
                let request = multi.unwrap_or_else(|| AskQuestion {
                    question: first.question.clone(),
                    options: first.options.clone(),
                    questions: None,
                });
                let mut object = serde_json::to_value(&request)
                    .unwrap_or_else(|_| Value::Object(Default::default()));
                let Some(ask) = ask.filter(AskRef::has_asker) else {
                    if let Some(map) = object.as_object_mut() {
                        map.insert("status".to_owned(), Value::String("no-person".to_owned()));
                        map.insert("note".to_owned(), Value::String(NO_PERSON_NOTE.to_owned()));
                    }
                    return Ok(object);
                };
                let outcome = ask.ask(request).await;
                if let (Some(map), Ok(Value::Object(outcome))) =
                    (object.as_object_mut(), serde_json::to_value(outcome))
                {
                    for (key, value) in outcome {
                        map.insert(key, value);
                    }
                }
                Ok(object)
            })
            .await?;
            Ok(ToolOutput::text(value.to_string()))
        })
    }
}

pub trait WidgetDesigner: Send + Sync {
    fn widget<'a>(
        &'a self,
        title: &'a str,
        brief: &'a str,
    ) -> BoxFuture<'a, Result<Option<String>, String>>;
}

pub struct WidgetTool {
    pub gate: GateContext,
    pub designer: Option<Arc<dyn WidgetDesigner>>,
    pub view_ref: Option<ViewRef>,
}

impl WidgetTool {
    pub fn new(gate: GateContext) -> Self {
        WidgetTool {
            gate,
            designer: None,
            view_ref: None,
        }
    }

    pub fn with_designer(mut self, designer: Arc<dyn WidgetDesigner>) -> Self {
        self.designer = Some(designer);
        self
    }

    pub fn with_view_ref(mut self, view_ref: ViewRef) -> Self {
        self.view_ref = Some(view_ref);
        self
    }
}

impl Tool for WidgetTool {
    fn name(&self) -> &str {
        "widget"
    }

    fn description(&self) -> String {
        "Shows an inline widget in the current chat for what is understood faster by looking at it or handling it. You write the brief and a designer with no access to this conversation draws it: visual, interactive, in both themes and for a narrow screen. Give it the question the person has and its answer, every fact, figure and text it may show, already checked and calculated, with units and dates, the https addresses of real photos when they exist, what the person may want to change or explore, and any button that should send you a message. It uses nothing that is not in the brief. Write it in the person's language and say what matters, not how it should look. It is shown as soon as it is ready and its HTML comes back to you. If it could not be drawn, answer with text."
            .to_owned()
    }

    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "title": {"type": "string", "minLength": 1, "maxLength": 120, "description": "Short title, in the person's language"},
                "brief": {"type": "string", "minLength": 1, "maxLength": 60000, "description": "Everything the widget needs, complete and exact"}
            },
            "required": ["title", "brief"]
        })
    }

    fn gates_itself(&self) -> bool {
        true
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let Some(object) = args.as_object() else {
                return Err(ToolError::Failed(
                    "widget arguments must be an object".to_owned(),
                ));
            };
            let title = object
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty() && count_chars(value) <= 120)
                .ok_or_else(|| ToolError::Failed("title must have 1 to 120 characters".to_owned()))?
                .to_owned();
            let brief = object
                .get("brief")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty() && count_chars(value) <= 60_000)
                .ok_or_else(|| {
                    ToolError::Failed("brief must have 1 to 60000 characters".to_owned())
                })?
                .to_owned();
            let gated_args = json!({"action": "show", "title": title, "brief": brief});
            let view_ref = current_run_scope()
                .and_then(|scope| scope.view_ref)
                .or_else(|| self.view_ref.clone());
            let designer = self.designer.clone();
            let value = gated_value("widget", &self.gate, &gated_args, || async move {
                let Some(view_ref) = view_ref.filter(ViewRef::is_available) else {
                    return Ok(json!({"ok": false, "error": "This channel cannot show widgets."}));
                };
                let Some(designer) = designer else {
                    return Ok(json!({"ok": false, "error": "The widget could not be drawn. Answer with text."}));
                };
                let code = match designer.widget(&title, &brief).await {
                    Ok(Some(code)) => code,
                    _ => {
                        return Ok(json!({"ok": false, "error": "The widget could not be drawn. Answer with text."}));
                    }
                };
                let full_code = format!("{OWN_CARD}{code}");
                let format = if code.trim_start().starts_with("<svg") {
                    ViewFormat::Svg
                } else {
                    ViewFormat::Html
                };
                let payload = ViewPayload {
                    title: title.clone(),
                    code: full_code,
                    format,
                };
                if view_ref.show(&payload).await.is_some_and(|result| result.is_err()) {
                    return Ok(json!({"ok": false, "error": "The widget could not be drawn. Answer with text."}));
                }
                Ok(json!({"ok": true, "title": title, "html": code}))
            })
            .await?;
            Ok(ToolOutput::text(value.to_string()))
        })
    }
}
