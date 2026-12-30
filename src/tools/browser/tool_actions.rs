use serde_json::{Value, json};

use super::handoff::{HANDOFF_MAX_WORDS, HandoffOutcome, handoff_word_count};
use super::search::SearchOptions;
use super::tool::BrowserTool;
use super::tool_schema::{
    ANSWER_RULES, BrowserAction, ParsedInput, TabsOp, parse_answer, require_url, save_shot,
    upload_path,
};
use super::types::{ActStep, ActVerb, MAX_EXTRACT_CHARS};

fn merge(mut value: Value, extra: Value) -> Value {
    if let (Some(target), Some(source)) = (value.as_object_mut(), extra.as_object()) {
        for (key, item) in source {
            target.insert(key.clone(), item.clone());
        }
    }
    value
}

struct PageText {
    url: String,
    title: String,
    text: String,
}

async fn answer(
    tool: &BrowserTool,
    question: &str,
    pages: Vec<PageText>,
    mode: &str,
) -> Result<Value, String> {
    let listed: Vec<Value> = pages
        .iter()
        .enumerate()
        .map(|(index, page)| {
            json!({
                "n": index + 1,
                "url": page.url,
                "title": page.title,
            })
        })
        .collect();
    let Some(answer_model) = &tool.answer_model else {
        let mut value = json!({
            "action": "ask",
            "mode": mode,
            "answer": null,
            "note": "no model configured",
        });
        if mode == "page" {
            if let Some(page) = pages.first() {
                value["url"] = json!(page.url);
                value["title"] = json!(page.title);
                value["text"] = json!(page.text);
            }
        } else {
            value["sources"] = json!(listed);
            value["sources_read"] = json!(pages.len());
        }
        return Ok(value);
    };
    let body = pages
        .iter()
        .enumerate()
        .map(|(index, page)| format!("[{}] {}\n{}", index + 1, page.url, page.text))
        .collect::<Vec<_>>()
        .join("\n\n---\n\n");
    let prompt = format!(
        "{ANSWER_RULES}\nUse only these sources and cite [n].\n\nQuestion: {question}\n\nSources:\n{body}"
    );
    let seen = answer_model.answer(&prompt).await?;
    let (parsed_answer, parsed_quotes) = parse_answer(&seen);
    let quotes: Vec<String> = parsed_quotes
        .into_iter()
        .filter(|quote| body.contains(quote))
        .collect();
    let final_answer = if quotes.is_empty() {
        None
    } else {
        parsed_answer
    };
    let mut value = json!({
        "action": "ask",
        "mode": mode,
        "answer": final_answer,
        "quotes": quotes,
    });
    if mode == "page" {
        if let Some(page) = pages.first() {
            value["url"] = json!(page.url);
            value["title"] = json!(page.title);
        }
    } else {
        value["sources"] = json!(listed);
        value["sources_read"] = json!(pages.len());
    }
    Ok(value)
}

pub(super) async fn execute_tool(
    tool: &BrowserTool,
    input: ParsedInput,
    run_key: &str,
) -> Result<Value, String> {
    let session = &tool.session;
    match input.action {
        BrowserAction::Search => {
            let outcome = session
                .search(
                    input.query.as_deref().unwrap_or(""),
                    &SearchOptions {
                        count: Some(input.count),
                        engine: input.engine,
                        ..SearchOptions::default()
                    },
                    run_key,
                )
                .await?;
            let extra = serde_json::to_value(&outcome).map_err(|error| error.to_string())?;
            Ok(merge(json!({"action": "search"}), extra))
        }
        BrowserAction::Open => {
            let url = require_url(input.url.as_deref(), "open")?;
            let opened = session.open(&url, input.new_tab, run_key).await?;
            let extra = serde_json::to_value(&opened).map_err(|error| error.to_string())?;
            Ok(merge(json!({"action": "open"}), extra))
        }
        BrowserAction::Read => {
            let max_chars = input.max_chars.unwrap_or(MAX_EXTRACT_CHARS);
            if let Some(url) = input.url.as_deref().filter(|url| !url.trim().is_empty()) {
                let tab = session.new_tab(run_key, Some(url)).await?;
                let read = session.read(max_chars, &tab.id).await?;
                let extra = serde_json::to_value(&read).map_err(|error| error.to_string())?;
                Ok(merge(json!({"action": "read", "tab": tab.id}), extra))
            } else {
                let read = session.read(max_chars, run_key).await?;
                let extra = serde_json::to_value(&read).map_err(|error| error.to_string())?;
                Ok(merge(json!({"action": "read"}), extra))
            }
        }
        BrowserAction::Ask => {
            let urls = input.urls.clone().unwrap_or_default();
            if !urls.is_empty() {
                let mut pages: Vec<PageText> = Vec::new();
                let mut total = 0usize;
                for url in urls {
                    if total >= 40_000 {
                        break;
                    }
                    let Ok(tab) = session.new_tab(run_key, Some(&url)).await else {
                        continue;
                    };
                    let limit = 8_000usize.min(40_000 - total);
                    let Ok(page) = session.read(limit, &tab.id).await else {
                        continue;
                    };
                    if page.text.trim().is_empty() {
                        continue;
                    }
                    total += page.text.chars().count();
                    pages.push(PageText {
                        url: page.url,
                        title: page.title,
                        text: page.text,
                    });
                }
                let question = input
                    .question
                    .as_deref()
                    .unwrap_or("Summarize the sources and note where they disagree.");
                return answer(tool, question, pages, "brief").await;
            }
            let target = match input.url.as_deref().filter(|url| !url.trim().is_empty()) {
                Some(url) => session.new_tab(run_key, Some(url)).await?.id,
                None => run_key.to_owned(),
            };
            let page = session.read(20_000, &target).await?;
            let pages = vec![PageText {
                url: page.url,
                title: page.title,
                text: page.text,
            }];
            let question = input.question.as_deref().unwrap_or("Summarize the page.");
            answer(tool, question, pages, "page").await
        }
        BrowserAction::Find => {
            let found = session
                .find(input.what.as_deref().unwrap_or(""), input.limit, run_key)
                .await?;
            let extra = serde_json::to_value(&found).map_err(|error| error.to_string())?;
            Ok(merge(json!({"action": "find"}), extra))
        }
        BrowserAction::Act => {
            let mut steps: Vec<ActStep> = match input.steps.clone() {
                Some(steps) => steps,
                None => match input.verb {
                    Some(verb) => vec![ActStep {
                        verb,
                        ref_id: input.ref_id.clone(),
                        selector: input.selector.clone(),
                        value: input.value.clone(),
                        at: input.at.clone(),
                        amount: input.amount,
                        dialog: input.dialog,
                        dialog_text: input.dialog_text.clone(),
                    }],
                    None => Vec::new(),
                },
            };
            if steps.is_empty() {
                return Err("browser 'act' requires do or steps".to_owned());
            }
            for step in &mut steps {
                if step.verb == ActVerb::Upload && step.value.is_none() && input.path.is_some() {
                    step.value = input.path.clone();
                }
                if step.dialog.is_none() && input.dialog.is_some() {
                    step.dialog = input.dialog;
                }
                if step.dialog_text.is_none() && input.dialog_text.is_some() {
                    step.dialog_text = input.dialog_text.clone();
                }
                if step.verb == ActVerb::Upload
                    && let Some(value) = &step.value
                {
                    step.value = Some(upload_path(
                        &tool.data_dir,
                        tool.readable_roots.as_deref(),
                        value,
                    )?);
                }
            }
            let done = session.act(&steps, run_key, &input.on_error).await?;
            let extra = serde_json::to_value(&done).map_err(|error| error.to_string())?;
            Ok(merge(json!({"action": "act"}), extra))
        }
        BrowserAction::Tabs => match input.op {
            TabsOp::New => {
                let tab = session.new_tab(run_key, input.url.as_deref()).await?;
                Ok(json!({
                    "action": "tabs",
                    "op": "new",
                    "tab": tab.id,
                    "url": tab.url,
                    "title": tab.title,
                }))
            }
            TabsOp::Switch => {
                let tab = input
                    .tab
                    .as_deref()
                    .ok_or_else(|| "tabs switch requires tab".to_owned())?;
                let meta = session.switch_tab(run_key, tab).await?;
                Ok(json!({
                    "action": "tabs",
                    "op": "switch",
                    "id": meta.id,
                    "url": meta.url,
                    "title": meta.title,
                }))
            }
            TabsOp::Close => {
                let tab = input
                    .tab
                    .as_deref()
                    .ok_or_else(|| "tabs close requires tab".to_owned())?;
                let outcome = session.close_tab(run_key, tab).await?;
                Ok(json!({
                    "action": "tabs",
                    "op": "close",
                    "closed": outcome.closed,
                    "active": outcome.active,
                }))
            }
            TabsOp::List => {
                let tabs = session.list_tabs(run_key).await;
                Ok(json!({"action": "tabs", "op": "list", "tabs": tabs}))
            }
        },
        BrowserAction::Shot => {
            let asks_question = input
                .question
                .as_deref()
                .map(|question| !question.trim().is_empty())
                .unwrap_or(false);
            if asks_question && session.has_protection() {
                return Err(
                    "shot with a question is disabled while credentials are protected; it returns once the page changes"
                        .to_owned(),
                );
            }
            let shot = session.screenshot(input.full_page, run_key).await?;
            let path = save_shot(&tool.data_dir, &shot.buffer)?;
            let vision = crate::tools::current_run_scope()
                .and_then(|scope| scope.capabilities)
                .and_then(|caps| caps.vision)
                .or(tool.vision);
            if vision == Some(false) {
                Ok(json!({
                    "action": "shot",
                    "path": path,
                    "bytes": shot.bytes,
                    "note": "model does not support vision",
                }))
            } else {
                Ok(json!({
                    "action": "shot",
                    "path": path,
                    "bytes": shot.bytes,
                    "media": [{"path": path, "mime": "image/png"}],
                }))
            }
        }
        BrowserAction::Eval => {
            if session.has_protection() {
                return Err(
                    "eval is disabled while credentials are protected; it returns once the page changes"
                        .to_owned(),
                );
            }
            let js = input
                .js
                .as_deref()
                .filter(|js| !js.trim().is_empty())
                .ok_or_else(|| "browser 'eval' requires js".to_owned())?;
            let outcome = session.evaluate(js, run_key).await?;
            let extra = serde_json::to_value(&outcome).map_err(|error| error.to_string())?;
            Ok(merge(json!({"action": "eval"}), extra))
        }
        BrowserAction::Handoff => {
            let no_person_note = "No one is available to take over the browser.";
            let Some(hub) = &tool.handoff else {
                return Ok(json!({
                    "action": "handoff",
                    "status": "no-person",
                    "note": no_person_note,
                }));
            };
            let scope = crate::tools::current_run_scope();
            let chat_session = scope
                .as_ref()
                .and_then(|scope| scope.chat_session_id.as_deref())
                .map(str::trim)
                .filter(|value| !value.is_empty());
            if scope.as_ref().is_some_and(|scope| scope.non_interactive) || chat_session.is_none() {
                return Ok(json!({
                    "action": "handoff",
                    "status": "no-person",
                    "note": no_person_note,
                }));
            }
            let message = input.message.as_deref().unwrap_or("").trim();
            if message.is_empty() {
                return Err("browser 'handoff' requires message".to_owned());
            }
            if handoff_word_count(message) > HANDOFF_MAX_WORDS {
                return Err(format!(
                    "browser 'handoff' message must be {HANDOFF_MAX_WORDS} words or fewer"
                ));
            }
            let outcome = hub.request(message, run_key, None, chat_session).await?;
            let (status, note) = match outcome {
                HandoffOutcome::Confirmed => (
                    "confirmed",
                    "The person completed the requested step and confirmed it. You have control of the browser again.",
                ),
                HandoffOutcome::NoConnection => (
                    "no-connection",
                    "The person did not connect to the browser in time; the requested step was not confirmed.",
                ),
                HandoffOutcome::Cancelled => (
                    "cancelled",
                    "The request was cancelled before the person confirmed.",
                ),
                HandoffOutcome::Busy => (
                    "busy",
                    "Another browser handoff is already waiting for the person.",
                ),
                HandoffOutcome::NoPerson => ("no-person", no_person_note),
            };
            Ok(json!({
                "action": "handoff",
                "status": status,
                "note": note,
            }))
        }
    }
}
