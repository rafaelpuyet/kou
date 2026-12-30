//! Asking the person: question shapes, option interpretation and the per-run ask target.
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use futures_util::future::BoxFuture;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::sync::LazyLock;

pub const PENDING_DECISION_NOTE: &str = "Use the most reasonable assumption only for reversible work within the request. Leave any step that requires the person's decision or consent pending.";

pub const NO_PERSON_NOTE: &str = "No one is available to answer. Use the most reasonable assumption only for reversible work within the request. Leave any step that requires the person's decision or consent pending.";

pub const NO_ANSWER_NOTE: &str = "The person did not answer within the time limit. Use the most reasonable assumption only for reversible work within the request. Leave any step that requires the person's decision or consent pending.";

/// Always offered with the options, so nobody is forced to pick one.
pub const FREE_TEXT_OPTION: &str = "I will write my answer";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuestionField {
    pub question: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AskQuestion {
    pub question: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub questions: Option<Vec<QuestionField>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub enum AskOutcome {
    Pending { id: i64 },
    Answered { answer: String },
    NoAnswer { note: String },
}

/// Per-run answer target: absent means there is no person (routine, subagent).
pub trait Asker: Send + Sync {
    fn ask<'a>(&'a self, question: AskQuestion) -> BoxFuture<'a, AskOutcome>;
}

pub struct FnAsker<F>(pub F);

impl<F> Asker for FnAsker<F>
where
    F: Fn(AskQuestion) -> BoxFuture<'static, AskOutcome> + Send + Sync,
{
    fn ask<'a>(&'a self, question: AskQuestion) -> BoxFuture<'a, AskOutcome> {
        (self.0)(question)
    }
}

#[derive(Clone, Default)]
pub struct AskRef {
    asker: Option<Arc<dyn Asker>>,
    used: Arc<AtomicBool>,
}

impl AskRef {
    pub fn new(asker: Arc<dyn Asker>) -> Self {
        AskRef {
            asker: Some(asker),
            used: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn no_person() -> Self {
        AskRef::default()
    }

    pub fn has_asker(&self) -> bool {
        self.asker.is_some()
    }

    pub fn used(&self) -> bool {
        self.used.load(Ordering::SeqCst)
    }

    pub fn mark_used(&self) {
        self.used.store(true, Ordering::SeqCst);
    }

    pub async fn ask(&self, question: AskQuestion) -> AskOutcome {
        let Some(asker) = &self.asker else {
            return AskOutcome::NoAnswer {
                note: NO_PERSON_NOTE.to_owned(),
            };
        };
        let outcome = asker.ask(question).await;
        self.mark_used();
        outcome
    }
}

pub fn question_options(options: Option<&[String]>) -> Vec<String> {
    let mut out: Vec<String> = options
        .unwrap_or(&[])
        .iter()
        .map(|option| option.trim().to_owned())
        .filter(|option| !option.is_empty())
        .collect();
    if !out.is_empty() {
        out.push(FREE_TEXT_OPTION.to_owned());
    }
    out
}

pub fn question_text(question: &str, options: &[String]) -> String {
    if options.is_empty() {
        return question.to_owned();
    }
    let list = options
        .iter()
        .enumerate()
        .map(|(index, option)| format!("{}. {option}", index + 1))
        .collect::<Vec<_>>()
        .join("\n");
    format!("{question}\n\n{list}")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AnswerVerdict {
    Option(String),
    FreeText,
    /// Choice-shaped but no match: keep waiting.
    Invalid,
    /// Not an answer: release the question and treat the message as a new turn.
    Loose,
}

static SINGLE_CHOICE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(\d+)\s*[.)]?$").expect("single choice"));
static CHOICE_LIST: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\d+(\s*[,;/]\s*\d+)+$").expect("choice list"));
static CHOICE_LIST_SPACES: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\d+(\s+\d+)+$").expect("choice list spaces"));

pub fn interpret_answer(raw: &str, options: &[String], awaiting_free_text: bool) -> AnswerVerdict {
    let text = raw.trim();
    if awaiting_free_text {
        return AnswerVerdict::Option(text.to_owned());
    }
    if options.is_empty() {
        return AnswerVerdict::Option(text.to_owned());
    }
    let all = question_options(Some(options));
    let free_index = all.len() - 1;
    if let Some(index) = all
        .iter()
        .position(|option| option.to_lowercase() == text.to_lowercase())
    {
        return if index == free_index {
            AnswerVerdict::FreeText
        } else {
            AnswerVerdict::Option(all[index].clone())
        };
    }
    if let Some(captures) = SINGLE_CHOICE.captures(text)
        && let Some(number) = captures
            .get(1)
            .and_then(|value| value.as_str().parse::<usize>().ok())
    {
        if number < 1 || number > all.len() {
            return AnswerVerdict::Invalid;
        }
        if number == all.len() {
            return AnswerVerdict::FreeText;
        }
        return AnswerVerdict::Option(all[number - 1].clone());
    }
    if CHOICE_LIST.is_match(text) || CHOICE_LIST_SPACES.is_match(text) {
        return AnswerVerdict::Invalid;
    }
    AnswerVerdict::Loose
}

/// One clock for every question of a call: the first arms it and nothing resets it.
#[derive(Debug, Clone)]
pub struct AskDeadline {
    timeout_ms: i64,
    at: Option<f64>,
}

impl AskDeadline {
    pub fn new(timeout_ms: i64) -> Self {
        AskDeadline {
            timeout_ms,
            at: None,
        }
    }

    /// Remaining milliseconds, arming the clock on the first call.
    pub fn remaining(&mut self, now_ms: i64) -> f64 {
        if self.timeout_ms <= 0 {
            return f64::INFINITY;
        }
        let now = now_ms as f64;
        let at = *self.at.get_or_insert(now + self.timeout_ms as f64);
        at - now
    }

    pub fn expired(&mut self, now_ms: i64) -> bool {
        self.remaining(now_ms) <= 0.0
    }
}
