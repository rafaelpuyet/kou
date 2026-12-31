use std::sync::Arc;
use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;

use super::backend::{ActTarget, DialogSeen, DialogSpec, PageDriver};
use super::redaction::MASKED;
use super::session_lifecycle::ensure_page;
use super::session_protection::{
    clean, fields_for, hold_page, holds_values, leaks, meta, track_filled_tab,
};
use super::session_state::{SessionInner, record_visited};
use super::types::{ActStep, ActStepResult, ActVerb, DialogAction, DialogResult, MAX_ACT_STEPS};

/// Part of a filled value pasted elsewhere would no longer be recognised as the value.
static CLIPBOARD_KEYS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)control|meta|shift.*(delete|insert)").expect("clipboard regex")
});

#[derive(Debug, Clone, Serialize)]
pub struct ActOutcome {
    pub url: String,
    pub title: String,
    pub steps: Vec<ActStepResult>,
}

struct ResolvedTarget {
    target: ActTarget,
    protected: bool,
}

/// Whether a selector points at a protected field: the agent cannot read or replace it.
async fn selector_is_protected(
    inner: &SessionInner,
    page: &Arc<dyn PageDriver>,
    selector: &str,
) -> bool {
    for field in fields_for(inner, page).await {
        if page
            .selector_matches(field.frame, &field.selector, selector)
            .await
        {
            return true;
        }
    }
    false
}

async fn target_for(
    inner: &SessionInner,
    page: &Arc<dyn PageDriver>,
    step: &ActStep,
    key: &str,
) -> Result<ResolvedTarget, String> {
    if let Some(at) = &step.at {
        return Ok(ResolvedTarget {
            target: ActTarget {
                selector: None,
                frame: 0,
                at: Some((at.x, at.y)),
            },
            protected: false,
        });
    }
    if let Some(ref_id) = &step.ref_id {
        let hit = inner
            .lock()
            .refs
            .get(key)
            .and_then(|map| map.get(ref_id))
            .cloned();
        let Some(hit) = hit else {
            return Err(format!("unknown ref {ref_id}; call find again"));
        };
        return Ok(ResolvedTarget {
            target: ActTarget {
                selector: Some(hit.selector),
                frame: hit.frame_index,
                at: None,
            },
            protected: hit.protected,
        });
    }
    if let Some(selector) = &step.selector
        && !selector.trim().is_empty()
    {
        let protected = selector_is_protected(inner, page, selector).await;
        return Ok(ResolvedTarget {
            target: ActTarget {
                selector: Some(selector.clone()),
                frame: 0,
                at: None,
            },
            protected,
        });
    }
    Err(format!(
        "act '{}' requires ref, selector or at",
        step.verb.as_str()
    ))
}

async fn run_step(
    inner: &SessionInner,
    page: &Arc<dyn PageDriver>,
    step: &ActStep,
    key: &str,
) -> Result<ActStepResult, String> {
    if step.verb == ActVerb::Back {
        hold_page(inner, page);
        page.go_back().await?;
        return Ok(ActStepResult::done(step.verb));
    }
    if step.verb == ActVerb::Press {
        let value = step.value.as_deref().unwrap_or("Enter");
        if CLIPBOARD_KEYS.is_match(value) && holds_values(inner, page).await {
            return Err(
                "key shortcuts are closed while a credential is filled on this page".to_owned(),
            );
        }
        page.press(value).await?;
        return Ok(ActStepResult::done(step.verb));
    }
    if step.verb == ActVerb::Scroll
        && step.ref_id.is_none()
        && step.selector.is_none()
        && step.at.is_none()
    {
        let amount = step.amount.unwrap_or(800);
        let value = page.scroll(None, amount).await?;
        let mut result = ActStepResult::done(step.verb);
        result.value = value;
        return Ok(result);
    }
    let resolved = target_for(inner, page, step, key).await?;
    if resolved.protected && matches!(step.verb, ActVerb::Fill | ActVerb::Select | ActVerb::Upload)
    {
        return Err(
            "protected field: the vault fills it; the agent cannot read or replace it".to_owned(),
        );
    }
    if resolved.target.frame != 0 {
        let frames = page.frame_urls().await;
        if resolved.target.frame >= frames.len() {
            return Err(format!(
                "frame {} is gone; call find again",
                resolved.target.frame
            ));
        }
    }
    let target = &resolved.target;
    match step.verb {
        ActVerb::Click => {
            let dialog = step.dialog.map(|action| DialogSpec {
                accept: action == DialogAction::Accept,
                text: step.dialog_text.clone(),
            });
            let seen: Option<DialogSeen> = page.click(target, dialog).await?;
            let mut result = ActStepResult::done(step.verb);
            result.dialog = seen.map(|seen| DialogResult {
                dialog_type: seen.dialog_type,
                message: seen.message,
                accepted: seen.accepted,
            });
            Ok(result)
        }
        ActVerb::Fill => {
            let value = step.value.clone().unwrap_or_default();
            let read = page.fill(target, &value).await?;
            let mut result = ActStepResult::done(step.verb);
            result.value = Some(read);
            Ok(result)
        }
        ActVerb::Select => {
            let value = step.value.clone().unwrap_or_default();
            page.select(target, &value).await?;
            let mut result = ActStepResult::done(step.verb);
            result.value = Some(value);
            Ok(result)
        }
        ActVerb::Upload => {
            let value = step.value.clone().unwrap_or_default();
            page.upload(target, &value).await?;
            let base = std::path::Path::new(&value)
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_else(|| value.clone());
            let mut result = ActStepResult::done(step.verb);
            result.value = Some(base);
            Ok(result)
        }
        ActVerb::Hover => {
            page.hover(target).await?;
            Ok(ActStepResult::done(step.verb))
        }
        ActVerb::Scroll => {
            let amount = step.amount.unwrap_or(800);
            if let Some((x, y)) = target.at {
                page.wheel(x, y, amount).await?;
            } else {
                page.scroll(Some(target), amount).await?;
            }
            Ok(ActStepResult::done(step.verb))
        }
        ActVerb::Back | ActVerb::Press => Ok(ActStepResult::done(step.verb)),
    }
}

/// Runs one or more interactions in order; each step reports what changed.
pub async fn act(
    inner: &Arc<SessionInner>,
    steps: &[ActStep],
    key: &str,
    on_error: &str,
) -> Result<ActOutcome, String> {
    if steps.is_empty() {
        return Err("act requires at least one step".to_owned());
    }
    if steps.len() > MAX_ACT_STEPS {
        return Err(format!("act accepts at most {MAX_ACT_STEPS} steps"));
    }
    let page = ensure_page(inner, key).await?;
    track_filled_tab(inner, &page).await;
    let mut results = Vec::new();
    for step in steps {
        match run_step(inner, &page, step, key).await {
            Ok(result) => results.push(result),
            Err(error) => {
                results.push(ActStepResult {
                    verb: step.verb,
                    ok: false,
                    value: None,
                    protected: None,
                    dialog: None,
                    error: Some(error),
                });
                if on_error == "stop" {
                    break;
                }
            }
        }
        track_filled_tab(inner, &page).await;
        record_visited(inner, &page).await;
    }
    for result in &mut results {
        if let Some(value) = &result.value
            && leaks(inner, &page, value).await
        {
            result.value = Some(MASKED.to_owned());
            result.protected = Some(true);
        }
        if let Some(error) = &result.error {
            result.error = Some(clean(inner, Some(&page), error).await);
        }
        if let Some(dialog) = &mut result.dialog {
            dialog.message = clean(inner, Some(&page), &dialog.message).await;
        }
    }
    let (url, title) = meta(inner, &page).await;
    Ok(ActOutcome {
        url,
        title,
        steps: results,
    })
}
