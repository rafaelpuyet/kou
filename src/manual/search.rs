use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;
use serde_json::Value;

use crate::manual::ManualError;
use crate::manual::ranking::hybrid_search;
use crate::manual::store::{ManualDoc, load_docs};
use crate::memory::Embedder;

const MAX_LANE: usize = 5;
const HIGHLIGHT_CHARS: usize = 400;

#[derive(Debug, Clone, Default)]
pub struct SearchInput {
    pub semantic: Vec<String>,
    pub keyword: Vec<String>,
    pub regex: Option<String>,
    pub ignore_case: Option<bool>,
    pub top_k: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManualCard {
    pub id: String,
    pub route: String,
    pub kind: String,
    pub covers: String,
    pub does_not_cover: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub via: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub highlight: Option<String>,
}

fn opt_string(args: &Value, key: &str) -> Result<Option<String>, ManualError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(ManualError::msg(format!("{key} must be a string"))),
    }
}

fn opt_bool(args: &Value, key: &str) -> Result<Option<bool>, ManualError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(*value)),
        Some(_) => Err(ManualError::msg(format!("{key} must be a boolean"))),
    }
}

fn opt_u64(args: &Value, key: &str) -> Result<Option<u64>, ManualError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(number)) if number.is_u64() || number.is_i64() => number
            .as_u64()
            .map(Some)
            .ok_or_else(|| ManualError::msg(format!("{key} must be a positive integer"))),
        Some(_) => Err(ManualError::msg(format!(
            "{key} must be a positive integer"
        ))),
    }
}

fn opt_terms(
    args: &Value,
    key: &str,
    max_chars: usize,
) -> Result<Option<Vec<String>>, ManualError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(items)) => {
            if items.len() > MAX_LANE {
                return Err(ManualError::msg(format!(
                    "{key} holds at most {MAX_LANE} terms"
                )));
            }
            let mut out = Vec::new();
            for item in items {
                let Some(text) = item.as_str() else {
                    return Err(ManualError::msg(format!(
                        "{key} must be an array of strings"
                    )));
                };
                if text.is_empty() || text.chars().count() > max_chars {
                    return Err(ManualError::msg(format!(
                        "each {key} term must have 1 to {max_chars} characters"
                    )));
                }
                out.push(text.to_owned());
            }
            Ok(Some(out))
        }
        Some(_) => Err(ManualError::msg(format!(
            "{key} must be an array of strings"
        ))),
    }
}

fn search_terms(terms: &[String]) -> Vec<String> {
    terms
        .iter()
        .map(|term| term.trim().to_owned())
        .filter(|term| !term.is_empty())
        .take(MAX_LANE)
        .collect()
}

pub fn search_inputs(args: &Value) -> Result<SearchInput, ManualError> {
    let query = match opt_string(args, "query")? {
        Some(value) => {
            let chars = value.chars().count();
            if chars == 0 || chars > 200 {
                return Err(ManualError::msg("query must have 1 to 200 characters"));
            }
            Some(value)
        }
        None => None,
    };
    let regex = match opt_string(args, "regex")? {
        Some(value) => {
            let chars = value.chars().count();
            if chars == 0 || chars > 300 {
                return Err(ManualError::msg("regex must have 1 to 300 characters"));
            }
            Some(value)
        }
        None => None,
    };
    let ignore_case = opt_bool(args, "ignoreCase")?;
    let semantic_input = opt_terms(args, "semantic", 1000)?;
    let keyword_input = opt_terms(args, "keyword", 200)?;
    let top_k = match opt_u64(args, "topK")? {
        Some(value) if (1..=20).contains(&value) => value as usize,
        Some(_) => return Err(ManualError::msg("topK must be between 1 and 20")),
        None => 10,
    };
    let terms = match &query {
        Some(value) => search_terms(std::slice::from_ref(value)),
        None => Vec::new(),
    };
    let semantic = match semantic_input {
        Some(list) => search_terms(&list),
        None => terms.clone(),
    };
    let keyword = match keyword_input {
        Some(list) => search_terms(&list),
        None if !terms.is_empty() => terms.clone(),
        None => semantic.clone(),
    };
    if semantic.is_empty() && keyword.is_empty() && regex.is_none() {
        return Err(ManualError::msg(
            "Search needs query, keyword, semantic or regex.",
        ));
    }
    Ok(SearchInput {
        semantic,
        keyword,
        regex,
        ignore_case,
        top_k,
    })
}

fn normalize_route(value: &str) -> String {
    static ROUTE_SPACES: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\s*>\s*").expect("route regex"));
    ROUTE_SPACES
        .replace_all(&value.to_lowercase(), " > ")
        .into_owned()
}

fn one_line(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn clip(text: &str, max: usize) -> String {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= max {
        return text.to_owned();
    }
    let keep = max.saturating_sub(1).max(1);
    let mut out: String = chars.into_iter().take(keep).collect();
    out.push('…');
    out
}

fn base_card(doc: &ManualDoc) -> ManualCard {
    ManualCard {
        id: doc.id.clone(),
        route: doc.route.clone(),
        kind: doc.kind.clone(),
        covers: doc.covers.clone().unwrap_or_default(),
        does_not_cover: doc.does_not_cover.clone().unwrap_or_default(),
        via: None,
        highlight: None,
    }
}

pub fn manual_search(
    data_dir: &Path,
    embedder: Option<&dyn Embedder>,
    input: &SearchInput,
) -> Result<Vec<ManualCard>, ManualError> {
    let docs = load_docs(data_dir)?;
    let current: Vec<ManualDoc> = docs
        .values()
        .filter(|doc| doc.state == "current")
        .cloned()
        .collect();
    let mut queries: Vec<String> = Vec::new();
    for query in input.semantic.iter().chain(input.keyword.iter()) {
        if !queries.contains(query) {
            queries.push(query.clone());
        }
    }
    let mut results: Vec<ManualCard> = Vec::new();
    let mut every_exact_matched = true;
    for query in &queries {
        let normalized = normalize_route(query);
        let mut matched = false;
        for doc in &current {
            if normalized == doc.id.to_lowercase() || normalized == normalize_route(&doc.route) {
                matched = true;
                if !results.iter().any(|card| card.id == doc.id) {
                    results.push(base_card(doc));
                }
            }
        }
        if !matched {
            every_exact_matched = false;
        }
    }
    if current.is_empty()
        || results.len() >= input.top_k
        || (input.regex.is_none() && every_exact_matched)
    {
        results.truncate(input.top_k);
        return Ok(results);
    }
    let pool = 40.max(input.top_k * 4);
    let hits = hybrid_search(&current, embedder, input, pool)?;
    for hit in hits {
        let doc = &current[hit.doc_index];
        if !results.iter().any(|card| card.id == doc.id) {
            let mut card = base_card(doc);
            card.via = Some(hit.via.iter().map(|kind| (*kind).to_owned()).collect());
            card.highlight = Some(clip(&one_line(&hit.body), HIGHLIGHT_CHARS));
            results.push(card);
        }
        if results.len() >= input.top_k {
            break;
        }
    }
    Ok(results)
}
