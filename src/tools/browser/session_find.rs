use std::collections::HashMap;
use std::sync::Arc;

use super::find_script::{FindPayload, PREPARE_FRAME_JS, find_expression};
use super::redaction::MASKED;
use super::session_lifecycle::ensure_page;
use super::session_protection::{fields_for, has_secrets, leaks, meta, track_filled_tab};
use super::session_state::SessionInner;
use super::types::{FindResult, FoundRef, MAX_REFS, RefTarget};

const LABEL_CHARS: usize = 90;

async fn mask_item(
    inner: &SessionInner,
    page: &Arc<dyn super::backend::PageDriver>,
    item: &mut super::find_script::FoundElement,
) {
    let label_hit = leaks(inner, page, &item.label).await;
    let value_hit = match &item.value {
        Some(value) => leaks(inner, page, value).await,
        None => false,
    };
    item.label = if label_hit {
        "[protected]".to_owned()
    } else {
        item.label.chars().take(LABEL_CHARS).collect()
    };
    if value_hit {
        item.value = Some(MASKED.to_owned());
    }
    if label_hit || value_hit {
        item.protected = Some(true);
    }
}

/// The last `find` becomes the set `act` can resolve.
pub async fn find(
    inner: &Arc<SessionInner>,
    what: &str,
    limit: usize,
    key: &str,
) -> Result<FindResult, String> {
    let page = ensure_page(inner, key).await?;
    track_filled_tab(inner, &page).await;
    let mut map: HashMap<String, RefTarget> = HashMap::new();
    let mut refs: Vec<FoundRef> = Vec::new();
    let mut total = 0usize;
    let frame_urls = page.frame_urls().await;
    let frame_count = frame_urls.len().max(1);
    let protected_fields = fields_for(inner, &page).await;
    // On a filled page the filter runs here, over masked text: matching inside the page would
    // tell whether a hidden value contains the words asked for.
    let guarded = has_secrets(inner, &page).await;
    let wanted = what.trim().to_lowercase();
    for index in 0..frame_count {
        if index > 0 {
            let _ = page.evaluate(index, PREPARE_FRAME_JS).await;
        }
        let covered: Vec<String> = protected_fields
            .iter()
            .filter(|field| field.frame == index)
            .map(|field| field.selector.clone())
            .collect();
        let script_filter = if guarded { "" } else { what };
        let script_limit = if guarded { 5_000 } else { MAX_REFS };
        let label_chars = if guarded { 10_000 } else { LABEL_CHARS };
        let expression = find_expression(script_filter, script_limit, label_chars, &covered);
        let Ok(value) = page.evaluate(index, &expression).await else {
            continue;
        };
        let Ok(payload) = serde_json::from_value::<FindPayload>(value) else {
            continue;
        };
        let payload_total = payload.total;
        let mut items = payload.items;
        for item in &mut items {
            mask_item(inner, &page, item).await;
        }
        let items: Vec<_> = if guarded {
            items
                .into_iter()
                .filter(|item| {
                    let text = format!(
                        "{} {} {} {}",
                        item.label,
                        item.role,
                        item.tag,
                        item.value.as_deref().unwrap_or("")
                    )
                    .to_lowercase();
                    text.contains(&wanted)
                })
                .collect()
        } else {
            items
        };
        total += if guarded { items.len() } else { payload_total };
        for item in items {
            if refs.len() >= limit {
                break;
            }
            let ref_id = format!("e{}", refs.len() + 1);
            let protected = item.protected == Some(true);
            map.insert(
                ref_id.clone(),
                RefTarget {
                    selector: item.selector.clone(),
                    frame_index: index,
                    label: item.label.clone(),
                    protected,
                },
            );
            refs.push(FoundRef {
                id: ref_id,
                tag: item.tag,
                role: item.role,
                label: item.label,
                value: item.value,
                selector: item.selector,
                frame: (index > 0).then_some(index),
                hidden: item.hidden.filter(|value| *value),
                protected: item.protected.filter(|value| *value),
                disabled: item.disabled.filter(|value| *value),
                checked: item.checked,
            });
        }
    }
    inner.lock().refs.insert(key.to_owned(), map);
    let (url, title) = meta(inner, &page).await;
    Ok(FindResult {
        url,
        title,
        truncated: total > refs.len(),
        refs,
    })
}
