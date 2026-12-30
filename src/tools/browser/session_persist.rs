use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::session_protection::clean;
use super::session_state::SessionInner;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SavedTab {
    pub key: String,
    pub run_key: String,
    pub url: String,
    pub used_at: i64,
    pub seq: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dormant: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SavedTabs {
    pub version: u32,
    pub seq: u64,
    pub tab_seq: u64,
    pub active: std::collections::BTreeMap<String, String>,
    pub tabs: Vec<SavedTab>,
}

/// The run that owns a tab: primary tabs are keyed by run, extra ones `run::N`.
pub fn run_key_for_tab(tab_key: &str) -> String {
    let Some(index) = tab_key.rfind("::") else {
        return tab_key.to_owned();
    };
    if index == 0 {
        return tab_key.to_owned();
    }
    let suffix = &tab_key[index + 2..];
    if !suffix.is_empty() && suffix.bytes().all(|byte| byte.is_ascii_digit()) {
        tab_key[..index].to_owned()
    } else {
        tab_key.to_owned()
    }
}

struct SnapshotEntry {
    key: String,
    page: std::sync::Arc<dyn super::backend::PageDriver>,
    used_at: i64,
    seq: u64,
}

struct SnapshotDormant {
    key: String,
    url: String,
    used_at: i64,
    seq: u64,
}

/// Persist URLs, order and active tab of the managed browser; never for an external CDP one.
pub async fn persist(inner: &SessionInner) {
    let Some(path) = inner.deps.tabs_path.clone() else {
        return;
    };
    let (pages, dormant, active, seq, tab_seq) = {
        let state = inner.lock();
        if state.persist_muted || inner.opts.cdp_endpoint.is_some() {
            return;
        }
        let pages = state
            .pages
            .iter()
            .map(|(key, entry)| SnapshotEntry {
                key: key.clone(),
                page: entry.page.clone(),
                used_at: entry.used_at,
                seq: entry.seq,
            })
            .collect::<Vec<_>>();
        let dormant = state
            .dormant
            .iter()
            .map(|(key, entry)| SnapshotDormant {
                key: key.clone(),
                url: entry.url.clone(),
                used_at: entry.used_at,
                seq: entry.seq,
            })
            .collect::<Vec<_>>();
        (
            pages,
            dormant,
            state.active.clone(),
            state.seq,
            state.tab_seq,
        )
    };
    let mut tabs = Vec::new();
    for entry in pages {
        if entry.page.is_closed() {
            continue;
        }
        let url = entry.page.url().await;
        let url = clean(inner, Some(&entry.page), &url).await;
        tabs.push(SavedTab {
            run_key: run_key_for_tab(&entry.key),
            key: entry.key,
            url,
            used_at: entry.used_at,
            seq: entry.seq,
            dormant: None,
        });
    }
    for entry in dormant {
        tabs.push(SavedTab {
            run_key: run_key_for_tab(&entry.key),
            key: entry.key,
            url: entry.url,
            used_at: entry.used_at,
            seq: entry.seq,
            dormant: Some(true),
        });
    }
    let keys: std::collections::HashSet<&str> = tabs.iter().map(|tab| tab.key.as_str()).collect();
    let active = active
        .into_iter()
        .filter(|(_, tab_key)| keys.contains(tab_key.as_str()))
        .collect::<std::collections::BTreeMap<_, _>>();
    let snapshot = SavedTabs {
        version: 1,
        seq,
        tab_seq,
        active,
        tabs,
    };
    if let Ok(json) = serde_json::to_string(&snapshot) {
        let _ = crate::atomic::write_atomic(&path, &json);
    }
}

pub fn load_saved_tabs(path: &Path) -> Option<SavedTabs> {
    let raw = std::fs::read_to_string(path).ok()?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    let object = value.as_object()?;
    if object.get("version").and_then(Value::as_u64) != Some(1) {
        return None;
    }
    let array = object.get("tabs")?.as_array()?;
    let mut tabs = Vec::new();
    for item in array {
        let Some(tab) = item.as_object() else {
            continue;
        };
        let (Some(key), Some(run_key), Some(url)) = (
            tab.get("key").and_then(Value::as_str),
            tab.get("runKey").and_then(Value::as_str),
            tab.get("url").and_then(Value::as_str),
        ) else {
            continue;
        };
        let (Some(used_at), Some(seq)) = (
            tab.get("usedAt").and_then(Value::as_i64),
            tab.get("seq").and_then(Value::as_u64),
        ) else {
            continue;
        };
        tabs.push(SavedTab {
            key: key.to_owned(),
            run_key: run_key.to_owned(),
            url: url.to_owned(),
            used_at,
            seq,
            dormant: (tab.get("dormant").and_then(Value::as_bool) == Some(true)).then_some(true),
        });
    }
    let mut active = std::collections::BTreeMap::new();
    if let Some(obj) = object.get("active").and_then(Value::as_object) {
        for (run_key, tab_key) in obj {
            if let Some(tab_key) = tab_key.as_str() {
                active.insert(run_key.clone(), tab_key.to_owned());
            }
        }
    }
    let seq = object.get("seq").and_then(Value::as_u64).unwrap_or(0);
    let tab_seq = object.get("tabSeq").and_then(Value::as_u64).unwrap_or(0);
    Some(SavedTabs {
        version: 1,
        seq,
        tab_seq,
        active,
        tabs,
    })
}
