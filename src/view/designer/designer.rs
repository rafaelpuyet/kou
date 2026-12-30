//! Designer service: turns approval briefs and widget briefs into accepted cards through an
//! injectable model answerer with fallback decided by the caller.

use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, LazyLock};

use kou_protocol::ApprovalCard;
use regex::{Captures, Regex};
use serde_json::Value;

use super::approval_card::approval_design;
use super::icons::{design_icon, design_icon_names};
use super::prompts::{APPROVAL_DESIGNER, WIDGET_DESIGNER};
use crate::view::rules::{ViewInput, validate_view};
use crate::view::text::{js_number, json_string, utf16_len, utf16_slice, utf16_slice_end};

const SAMPLE_CHARS: usize = 1_500;

static DATA_TAG: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)<(/?)data>").expect("data tag regex"));
static WIDGET_START: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)<(?:style|div|section|article|main|figure|svg|link)\b")
        .expect("widget start regex")
});
static ICON_MARKUP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)<i data-icon="([a-z]+)"([^<>]*)>\s*</i>"#).expect("icon markup regex")
});

pub static WIDGET_PROMPT: LazyLock<String> =
    LazyLock::new(|| WIDGET_DESIGNER.replacen("{{icons}}", &design_icon_names().join(", "), 1));

#[derive(Debug, Clone, Default, PartialEq)]
pub struct ApprovalBrief {
    pub tool: String,
    pub name: Option<String>,
    pub description: Option<String>,
    pub args: Value,
    pub request: Option<String>,
}

#[derive(Clone)]
pub struct Designer {
    ask: Option<Arc<dyn AskDesigner>>,
}

/// Runs one answer of the profile's model. The accept callback decides whether it serves; the
/// backup model gets its turn when it does not.
pub trait AskDesigner: Send + Sync {
    fn approval<'a>(
        &'a self,
        system: &'a str,
        content: &'a str,
        accept: &'a (dyn Fn(&str) -> Option<ApprovalCard> + Send + Sync),
    ) -> Pin<Box<dyn Future<Output = Option<ApprovalCard>> + Send + 'a>>;

    fn widget<'a>(
        &'a self,
        system: &'a str,
        content: &'a str,
        accept: &'a (dyn Fn(&str) -> Option<String> + Send + Sync),
    ) -> Pin<Box<dyn Future<Output = Option<String>> + Send + 'a>>;
}

/// The closing mark cannot be forged from inside.
fn data(text: &str) -> String {
    let escaped = DATA_TAG.replace_all(text, "<${1} data>");
    format!("<data>\n{escaped}\n</data>")
}

fn append_field(out: &mut String, first: &mut bool, key: &str, rendered: &str) {
    if !*first {
        out.push_str(",\n");
    }
    *first = false;
    out.push(' ');
    out.push_str(&json_string(key));
    out.push_str(": ");
    out.push_str(rendered);
}

fn stringify_sampled(value: &Value, depth: usize) -> String {
    match value {
        Value::Null => "null".to_owned(),
        Value::Bool(flag) => flag.to_string(),
        Value::Number(number) => js_number(number),
        Value::String(text) => {
            let length = utf16_len(text);
            if length > SAMPLE_CHARS {
                json_string(&format!(
                    "{}… ({length} characters)",
                    utf16_slice(text, 0, SAMPLE_CHARS)
                ))
            } else {
                json_string(text)
            }
        }
        Value::Array(items) => {
            if items.is_empty() {
                return "[]".to_owned();
            }
            let padding = " ".repeat(depth + 1);
            let closing = " ".repeat(depth);
            let mut out = String::from("[\n");
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push_str(",\n");
                }
                out.push_str(&padding);
                out.push_str(&stringify_sampled(item, depth + 1));
            }
            out.push('\n');
            out.push_str(&closing);
            out.push(']');
            out
        }
        Value::Object(map) => {
            if map.is_empty() {
                return "{}".to_owned();
            }
            let padding = " ".repeat(depth + 1);
            let closing = " ".repeat(depth);
            let mut out = String::from("{\n");
            for (index, (key, item)) in map.iter().enumerate() {
                if index > 0 {
                    out.push_str(",\n");
                }
                out.push_str(&padding);
                out.push_str(&json_string(key));
                out.push_str(": ");
                out.push_str(&stringify_sampled(item, depth + 1));
            }
            out.push('\n');
            out.push_str(&closing);
            out.push('}');
            out
        }
    }
}

fn brief_json(brief: &ApprovalBrief) -> String {
    let mut out = String::from("{\n");
    let mut first = true;
    append_field(&mut out, &mut first, "tool", &json_string(&brief.tool));
    if let Some(name) = &brief.name {
        append_field(&mut out, &mut first, "name", &json_string(name));
    }
    if let Some(description) = &brief.description {
        append_field(
            &mut out,
            &mut first,
            "description",
            &json_string(description),
        );
    }
    append_field(
        &mut out,
        &mut first,
        "arguments",
        &stringify_sampled(&brief.args, 1),
    );
    out.push_str("\n}");
    out
}

fn approval_content(brief: &ApprovalBrief) -> String {
    let request = brief.request.as_deref().unwrap_or("");
    format!(
        "{}\n\nThe person last said:\n{}",
        data(&brief_json(brief)),
        data(utf16_slice_end(request, SAMPLE_CHARS))
    )
}

fn count_matches(pattern: &str, text: &str) -> usize {
    Regex::new(pattern)
        .map(|regex| regex.find_iter(text).count())
        .unwrap_or(0)
}

pub fn widget_code(answer: &str, title: &str) -> Option<String> {
    let start = WIDGET_START.find(answer)?.start();
    let end = answer.rfind('>')?;
    if end <= start {
        return None;
    }
    let code = &answer[start..=end];
    let replaced = ICON_MARKUP
        .replace_all(code, |captures: &Captures<'_>| -> String {
            let name = captures
                .get(1)
                .map_or("", |matched| matched.as_str())
                .to_lowercase();
            let rest = captures.get(2).map_or("", |matched| matched.as_str());
            match design_icon(&name) {
                Some(shape) => format!(
                    "<i{rest}><svg viewBox=\"0 0 256 256\" width=\"1em\" height=\"1em\" fill=\"currentColor\" aria-hidden=\"true\"><path d=\"{shape}\"/></svg></i>"
                ),
                None => String::new(),
            }
        })
        .into_owned();
    for tag in ["style", "script"] {
        let opened = count_matches(&format!(r"(?i)<{tag}\b"), &replaced);
        let closed = count_matches(&format!(r"(?i)</{tag}>"), &replaced);
        if opened != closed {
            return None;
        }
    }
    let input = ViewInput {
        title: title.to_owned(),
        code: replaced.clone(),
    };
    validate_view(&input).is_none().then_some(replaced)
}

pub fn create_designer(ask: Arc<dyn AskDesigner>) -> Designer {
    Designer { ask: Some(ask) }
}

impl Designer {
    pub fn disabled() -> Self {
        Designer { ask: None }
    }

    pub fn is_enabled(&self) -> bool {
        self.ask.is_some()
    }

    pub async fn approval(&self, brief: ApprovalBrief) -> Option<ApprovalCard> {
        let ask = self.ask.as_ref()?;
        let content = approval_content(&brief);
        let accept = |answer: &str| approval_design(answer, &brief.args);
        ask.approval(APPROVAL_DESIGNER, &content, &accept).await
    }

    pub async fn widget(&self, title: &str, brief: &str) -> Option<String> {
        let ask = self.ask.as_ref()?;
        let content = format!("Title: {title}\n\n{}", data(brief));
        let accept = |answer: &str| widget_code(answer, title);
        ask.widget(&WIDGET_PROMPT, &content, &accept).await
    }
}
