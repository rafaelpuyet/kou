// Reusable implementation of the memory search action: input parsing and validation,
// retrieval, and the path + highlight result shape.
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use crate::memory::MemoryError;
use crate::memory::loader::MemoryOptions;
use crate::memory::search::embedder::Embedder;
use crate::memory::search::paths::{SearchPaths, search_paths_for};
use crate::memory::search::reranker::Reranker;
use crate::memory::search::retrieve::{MemorySearchHit, SearchQuery, search_memory_with_reranker};

pub const MAX_LANE: usize = 5;
pub const HIGHLIGHT_CHARS: usize = 500;

#[derive(Debug, Clone, Default, PartialEq)]
pub struct SearchQueryInput {
    pub query: Option<String>,
    pub regex: Option<String>,
    pub ignore_case: Option<bool>,
    pub semantic: Option<Vec<String>>,
    pub keyword: Option<Vec<String>>,
    pub top_k: Option<usize>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SearchInputs {
    pub semantic: Vec<String>,
    pub keyword: Vec<String>,
    pub regex: Option<String>,
    pub ignore_case: Option<bool>,
    pub top_k: usize,
}

fn opt_string(args: &Value, key: &str) -> Result<Option<String>, MemoryError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(MemoryError::invalid(format!("{key} must be a string"))),
    }
}

fn opt_bool(args: &Value, key: &str) -> Result<Option<bool>, MemoryError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(*value)),
        Some(_) => Err(MemoryError::invalid(format!("{key} must be a boolean"))),
    }
}

fn opt_u64(args: &Value, key: &str) -> Result<Option<u64>, MemoryError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(number)) => number
            .as_u64()
            .map(Some)
            .ok_or_else(|| MemoryError::invalid(format!("{key} must be a positive integer"))),
        Some(_) => Err(MemoryError::invalid(format!(
            "{key} must be a positive integer"
        ))),
    }
}

fn bounded_string(
    args: &Value,
    key: &str,
    min: usize,
    max: usize,
) -> Result<Option<String>, MemoryError> {
    let Some(value) = opt_string(args, key)? else {
        return Ok(None);
    };
    let chars = value.chars().count();
    if chars < min || chars > max {
        return Err(MemoryError::invalid(format!(
            "{key} must have {min} to {max} characters"
        )));
    }
    Ok(Some(value))
}

fn terms_arg(
    args: &Value,
    key: &str,
    max_chars: usize,
) -> Result<Option<Vec<String>>, MemoryError> {
    let values = match args.get(key) {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::Array(items)) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let Some(text) = item.as_str() else {
                    return Err(MemoryError::invalid(format!(
                        "{key} must be an array of strings"
                    )));
                };
                out.push(text.to_owned());
            }
            out
        }
        Some(_) => {
            return Err(MemoryError::invalid(format!(
                "{key} must be an array of strings"
            )));
        }
    };
    if values.len() > MAX_LANE {
        return Err(MemoryError::invalid(format!(
            "{key} holds at most {MAX_LANE} terms"
        )));
    }
    for value in &values {
        let chars = value.chars().count();
        if chars == 0 || chars > max_chars {
            return Err(MemoryError::invalid(format!(
                "each {key} term must have 1 to {max_chars} characters"
            )));
        }
    }
    Ok(Some(values))
}

pub fn parse_search_query(args: &Value) -> Result<SearchQueryInput, MemoryError> {
    let top_k = match opt_u64(args, "topK")? {
        Some(value) if (1..=20).contains(&value) => Some(value as usize),
        Some(_) => {
            return Err(MemoryError::invalid(
                "topK must be an integer between 1 and 20",
            ));
        }
        None => None,
    };
    Ok(SearchQueryInput {
        query: bounded_string(args, "query", 1, 200)?,
        regex: bounded_string(args, "regex", 1, 300)?,
        ignore_case: opt_bool(args, "ignoreCase")?,
        semantic: terms_arg(args, "semantic", 1000)?,
        keyword: terms_arg(args, "keyword", 200)?,
        top_k,
    })
}

pub fn search_terms(terms: Option<&[String]>) -> Vec<String> {
    terms
        .unwrap_or(&[])
        .iter()
        .map(|term| term.trim().to_owned())
        .filter(|term| !term.is_empty())
        .take(MAX_LANE)
        .collect()
}

pub fn search_inputs(query: &SearchQueryInput) -> Result<SearchInputs, MemoryError> {
    let terms = search_terms(query.query.as_ref().map(std::slice::from_ref));
    let semantic = match &query.semantic {
        Some(values) => search_terms(Some(values)),
        None => terms.clone(),
    };
    let keyword = match &query.keyword {
        Some(values) => search_terms(Some(values)),
        None if !terms.is_empty() => terms,
        None => semantic.clone(),
    };
    if semantic.is_empty() && keyword.is_empty() && query.regex.is_none() {
        return Err(MemoryError::invalid(
            "Search needs query, keyword, semantic or regex.",
        ));
    }
    Ok(SearchInputs {
        semantic,
        keyword,
        regex: query.regex.clone(),
        ignore_case: query.ignore_case,
        top_k: query.top_k.unwrap_or(10),
    })
}

pub fn search_inputs_from_json(args: &Value) -> Result<SearchInputs, MemoryError> {
    search_inputs(&parse_search_query(args)?)
}

fn one_line(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn clip(value: &str, max: usize) -> String {
    if value.chars().count() <= max {
        return value.to_owned();
    }
    let mut clipped: String = value.chars().take(max.saturating_sub(1)).collect();
    clipped.push('…');
    clipped
}

fn round_score(score: f64) -> f64 {
    (score * 10_000.0).round() / 10_000.0
}

pub fn format_search_results(hits: &[MemorySearchHit]) -> Value {
    let results: Vec<Value> = hits
        .iter()
        .map(|hit| {
            json!({
                "path": hit.path,
                "heading": hit.heading,
                "highlight": clip(&one_line(&hit.text), HIGHLIGHT_CHARS),
                "score": round_score(hit.score),
                "via": hit.via,
            })
        })
        .collect();
    json!({ "total": results.len(), "results": results })
}

pub fn execute_search_inputs(
    inputs: &SearchInputs,
    paths: &SearchPaths,
    embedder: Option<&dyn Embedder>,
    reranker: Option<&dyn Reranker>,
) -> Result<Value, MemoryError> {
    let query = SearchQuery {
        semantic: inputs.semantic.clone(),
        keyword: inputs.keyword.clone(),
        regex: inputs.regex.clone(),
        ignore_case: inputs.ignore_case,
        top_k: Some(inputs.top_k),
        candidate_k: None,
    };
    let hits = search_memory_with_reranker(paths, embedder, reranker, &query)?;
    Ok(format_search_results(&hits))
}

pub fn execute_memory_search(
    args: &Value,
    data_dir: &Path,
    opts: &MemoryOptions,
    embedder: Option<&dyn Embedder>,
    reranker: Option<&dyn Reranker>,
) -> Result<Value, MemoryError> {
    let inputs = search_inputs_from_json(args)?;
    let paths = search_paths_for(data_dir, opts);
    execute_search_inputs(&inputs, &paths, embedder, reranker)
}

/// Reusable memory search action with a fixed data directory and memory options.
pub struct MemorySearchTool {
    data_dir: PathBuf,
    opts: MemoryOptions,
}

impl MemorySearchTool {
    pub fn new(data_dir: impl Into<PathBuf>, opts: MemoryOptions) -> Self {
        MemorySearchTool {
            data_dir: data_dir.into(),
            opts,
        }
    }

    pub fn execute(
        &self,
        args: &Value,
        embedder: Option<&dyn Embedder>,
        reranker: Option<&dyn Reranker>,
    ) -> Result<Value, MemoryError> {
        execute_memory_search(args, &self.data_dir, &self.opts, embedder, reranker)
    }
}
