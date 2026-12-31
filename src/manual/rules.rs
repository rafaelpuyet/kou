use std::collections::{BTreeMap, HashSet};
use std::sync::LazyLock;

use regex::Regex;

use crate::manual::store::{Docs, ManualDoc};

static EXPANDED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)===\s*[A-Za-z0-9_.-]+@|^--- coverage ---$").expect("expanded regex")
});

pub fn cycle_through(docs: &Docs, doc: &ManualDoc) -> Option<String> {
    let mut graph: BTreeMap<String, Vec<String>> = docs
        .values()
        .map(|entry| (entry.id.clone(), entry.requires.clone()))
        .collect();
    graph.insert(doc.id.clone(), doc.requires.clone());
    for start in graph.keys() {
        let mut stack = graph.get(start).cloned().unwrap_or_default();
        let mut seen = HashSet::new();
        while let Some(next) = stack.pop() {
            if &next == start {
                return Some(start.clone());
            }
            if !seen.insert(next.clone()) {
                continue;
            }
            if let Some(neighbors) = graph.get(&next) {
                stack.extend(neighbors.iter().cloned());
            }
        }
    }
    None
}

pub fn conflicting_manual_id(docs: &Docs, id: &str) -> Option<String> {
    let key = id.to_lowercase();
    for doc in docs.values() {
        if doc.id != id
            && (doc.id.to_lowercase() == key || doc.file.to_lowercase() == format!("{key}.md"))
        {
            return Some(doc.id.clone());
        }
    }
    None
}

pub fn write_reasons(
    docs: &Docs,
    next: &ManualDoc,
    version: Option<i64>,
    allow_drop: &[String],
) -> Vec<String> {
    let mut reasons = Vec::new();
    if EXPANDED.is_match(&next.body) {
        reasons.push(
            "the body carries expanded text (=== id@date or --- coverage ---): save the document, not what was read"
                .to_owned(),
        );
    }
    let unknown: Vec<&String> = next
        .requires
        .iter()
        .filter(|id| !docs.contains_key(*id) && *id != &next.id)
        .collect();
    if !unknown.is_empty() {
        let joined = unknown
            .iter()
            .map(|id| id.as_str())
            .collect::<Vec<_>>()
            .join(", ");
        reasons.push(format!("requires documents that do not exist: {joined}"));
    }
    if next.requires.contains(&next.id) {
        reasons.push("a document cannot require itself".to_owned());
    }
    match docs.get(&next.id) {
        Some(current) => {
            let not_allowed: Vec<&String> = current
                .requires
                .iter()
                .filter(|id| !next.requires.contains(*id))
                .filter(|id| !allow_drop.contains(*id))
                .collect();
            if !not_allowed.is_empty() {
                let joined = not_allowed
                    .iter()
                    .map(|id| id.as_str())
                    .collect::<Vec<_>>()
                    .join(", ");
                reasons.push(format!(
                    "drops requirements: {joined}; pass allowDrop to remove one on purpose"
                ));
            }
            match version {
                None => reasons.push(format!(
                    "the document is at version {}: pass version {} to overwrite it",
                    current.version, current.version
                )),
                Some(given) if given != current.version => reasons.push(format!(
                    "stale version: the document is at {}, not {given}",
                    current.version
                )),
                Some(_) => {}
            }
        }
        None => {
            if let Some(conflicting) = conflicting_manual_id(docs, &next.id) {
                reasons.push(format!("document ID conflicts with {conflicting}"));
            }
            if version.is_some() {
                reasons.push("stale version: the document no longer exists".to_owned());
            }
        }
    }
    if let Some(start) = cycle_through(docs, next) {
        reasons.push(format!("creates a cycle: {start} would reach itself"));
    }
    reasons
}
