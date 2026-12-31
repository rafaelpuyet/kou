use std::path::PathBuf;
use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::{Value, json};

use crate::agent::invalidate_frozen_system;
use crate::config::Config;
use crate::memory::{
    LiveMemoryModels, MemoryConfigSource, MemoryLimits, MemoryOptions, MemoryStore, SearchPaths,
    SearchQuery, search_memory_with_reranker, search_paths_for,
};
use crate::tools::params::{opt_bool, opt_string, opt_string_list, opt_u64};
use crate::tools::registry::{Tool, ToolError, ToolOutput};

/// Notes every conversation reads in its instructions.
const PROFILE_NOTES: [&str; 2] = ["MEMORY.md", "USER.md"];
const MAX_TERMS: usize = 5;
const HIGHLIGHT_CHARS: usize = 500;

pub struct MemoryTool {
    data_dir: PathBuf,
    memory_dir: PathBuf,
    models: Arc<LiveMemoryModels>,
    limits: MemoryLimits,
}

impl MemoryTool {
    pub fn with_limits(mut self, limits: MemoryLimits) -> Self {
        self.limits = limits;
        self
    }

    pub fn new(data_dir: impl Into<PathBuf>, memory_dir: impl Into<PathBuf>) -> Self {
        let data_dir = data_dir.into();
        let memory_dir = memory_dir.into();
        let config = Config::default();
        let embeddings = config.embeddings;
        let reranker = config.reranker;
        let models = Arc::new(LiveMemoryModels::new(
            data_dir.clone(),
            Arc::new(move || (embeddings.clone(), reranker.clone())),
        ));
        MemoryTool {
            data_dir,
            memory_dir,
            models,
            limits: MemoryLimits::default(),
        }
    }

    pub fn with_models(
        data_dir: impl Into<PathBuf>,
        memory_dir: impl Into<PathBuf>,
        source: MemoryConfigSource,
    ) -> Self {
        let data_dir = data_dir.into();
        let memory_dir = memory_dir.into();
        let models = Arc::new(LiveMemoryModels::new(data_dir.clone(), source));
        MemoryTool {
            data_dir,
            memory_dir,
            models,
            limits: MemoryLimits::default(),
        }
    }

    fn options(&self) -> MemoryOptions {
        MemoryOptions {
            memory_dir: Some(self.memory_dir.to_string_lossy().into_owned()),
        }
    }

    fn store(&self) -> Result<MemoryStore, ToolError> {
        MemoryStore::new(&self.data_dir, &self.options(), self.limits)
            .map_err(|error| ToolError::Failed(error.to_string()))
    }
}

fn fail(error: impl std::fmt::Display) -> ToolError {
    ToolError::Failed(error.to_string())
}

fn require_string(args: &Value, key: &str) -> Result<String, ToolError> {
    opt_string(args, key)?.ok_or_else(|| ToolError::Failed(format!("{key} is required")))
}

fn version_arg(args: &Value) -> Result<Option<String>, ToolError> {
    let Some(version) = opt_string(args, "version")? else {
        return Ok(None);
    };
    let valid = version.len() == 64
        && version
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte));
    if !valid {
        return Err(ToolError::Failed(
            "version must be 64 lowercase hex characters".to_owned(),
        ));
    }
    Ok(Some(version))
}

fn bounded_string(args: &Value, key: &str, max: usize) -> Result<Option<String>, ToolError> {
    let Some(value) = opt_string(args, key)? else {
        return Ok(None);
    };
    let chars = value.chars().count();
    if chars == 0 || chars > max {
        return Err(ToolError::Failed(format!(
            "{key} must have 1 to {max} characters"
        )));
    }
    Ok(Some(value))
}

fn terms_arg(args: &Value, key: &str, max_chars: usize) -> Result<Option<Vec<String>>, ToolError> {
    let Some(values) = opt_string_list(args, key)? else {
        return Ok(None);
    };
    if values.len() > MAX_TERMS {
        return Err(ToolError::Failed(format!(
            "{key} holds at most {MAX_TERMS} terms"
        )));
    }
    for value in &values {
        let chars = value.chars().count();
        if chars == 0 || chars > max_chars {
            return Err(ToolError::Failed(format!(
                "each {key} term must have 1 to {max_chars} characters"
            )));
        }
    }
    Ok(Some(
        values
            .into_iter()
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty())
            .take(MAX_TERMS)
            .collect(),
    ))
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

impl MemoryTool {
    fn search_action(&self, args: &Value) -> Result<Value, ToolError> {
        let query = bounded_string(args, "query", 200)?;
        let regex = bounded_string(args, "regex", 300)?;
        let ignore_case = opt_bool(args, "ignoreCase")?;
        let semantic_input = terms_arg(args, "semantic", 1000)?;
        let keyword_input = terms_arg(args, "keyword", 200)?;
        let terms = query
            .into_iter()
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty())
            .take(MAX_TERMS)
            .collect::<Vec<_>>();
        let semantic = semantic_input.unwrap_or_else(|| terms.clone());
        let keyword = keyword_input.unwrap_or_else(|| {
            if terms.is_empty() {
                semantic.clone()
            } else {
                terms
            }
        });
        if semantic.is_empty() && keyword.is_empty() && regex.is_none() {
            return Err(ToolError::Failed(
                "Search needs query, keyword, semantic or regex.".to_owned(),
            ));
        }
        let top_k = match opt_u64(args, "topK")? {
            Some(value) if (1..=20).contains(&value) => Some(value as usize),
            Some(_) => {
                return Err(ToolError::Failed(
                    "topK must be an integer between 1 and 20".to_owned(),
                ));
            }
            None => None,
        };
        let limit = match opt_u64(args, "limit")? {
            Some(value) if (1..=50).contains(&value) => Some(value as usize),
            Some(_) => {
                return Err(ToolError::Failed(
                    "limit must be an integer between 1 and 50".to_owned(),
                ));
            }
            None => None,
        };
        let search_query = SearchQuery {
            semantic,
            keyword,
            regex,
            ignore_case,
            top_k: Some(top_k.or(limit).unwrap_or(10)),
            candidate_k: None,
        };
        let paths: SearchPaths = search_paths_for(&self.data_dir, &self.options());
        let (embedder, reranker) = self.models.resolve();
        let hits = search_memory_with_reranker(
            &paths,
            Some(embedder.as_ref()),
            reranker.as_deref(),
            &search_query,
        )
        .map_err(fail)?;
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
        Ok(json!({"total": results.len(), "results": results}))
    }

    fn list_action(&self, args: &Value) -> Result<Value, ToolError> {
        let path = opt_string(args, "path")?.unwrap_or_default();
        let list = self.store()?.list(Some(&path)).map_err(fail)?;
        let mut output = json!({
            "path": list.path,
            "folders": list.folders,
            "notes": list.notes,
        });
        if let Some(profile) = list.profile {
            output["profile"] = json!(profile);
        }
        if let Some(journal) = list.journal {
            output["journal"] = json!(journal);
        }
        Ok(output)
    }

    fn read_action(&self, args: &Value) -> Result<Value, ToolError> {
        let path = require_string(args, "path")?;
        let store = self.store()?;
        if opt_bool(args, "raw")? == Some(true) {
            let raw = store.read_raw(&path).map_err(fail)?;
            return Ok(json!({"path": raw.path, "content": raw.content, "version": raw.version}));
        }
        let note = store.read_note(&path).map_err(fail)?;
        let documents: Vec<Value> = note
            .documents
            .iter()
            .map(|document| json!({"path": document.path, "content": document.content}))
            .collect();
        let omitted: Vec<Value> = note
            .omitted
            .iter()
            .map(|item| json!({"path": item.path, "reason": item.reason}))
            .collect();
        Ok(json!({
            "path": note.path,
            "version": note.version,
            "documents": documents,
            "omitted": omitted,
            "complete": note.complete,
        }))
    }

    fn write_action(&self, args: &Value) -> Result<Value, ToolError> {
        let path = require_string(args, "path")?;
        let content = require_string(args, "content")?;
        let version = version_arg(args)?;
        let written = self
            .store()?
            .write(&path, &content, version.as_deref())
            .map_err(fail)?;
        if written.changed
            && PROFILE_NOTES
                .iter()
                .any(|note| written.path == format!("profiles/default/{note}"))
        {
            invalidate_frozen_system(&self.data_dir, None);
        }
        Ok(json!({"path": written.path, "version": written.version, "changed": written.changed}))
    }

    fn move_action(&self, args: &Value) -> Result<Value, ToolError> {
        let path = require_string(args, "path")?;
        let to = require_string(args, "to")?;
        let moved = self.store()?.move_note(&path, &to).map_err(fail)?;
        Ok(json!({"ok": moved.ok, "path": moved.path, "moved": moved.moved}))
    }

    fn delete_action(&self, args: &Value) -> Result<Value, ToolError> {
        let path = require_string(args, "path")?;
        let version = version_arg(args)?;
        let deleted = self
            .store()?
            .delete_note(&path, version.as_deref())
            .map_err(fail)?;
        Ok(json!({"ok": deleted.ok, "deleted": deleted.deleted}))
    }

    fn execute(&self, args: &Value) -> Result<Value, ToolError> {
        let action = opt_string(args, "action")?.unwrap_or_default();
        match action.as_str() {
            "search" => self.search_action(args),
            "list" => self.list_action(args),
            "read" => self.read_action(args),
            "write" => self.write_action(args),
            "move" => self.move_action(args),
            "delete" => self.delete_action(args),
            other => Err(ToolError::Failed(format!("unknown action: {other}"))),
        }
    }
}

impl Tool for MemoryTool {
    fn name(&self) -> &str {
        "memory"
    }

    fn description(&self) -> String {
        "Your memory notes. Search with query, exact keyword terms, semantic phrasings or regex patterns. `list` browses a folder, `read` opens a note (raw for the stored Markdown and version), \
         `write` creates or replaces it, `move` renames its path and `delete` removes it. Read before editing or deleting; pass the version when you have it."
            .to_owned()
    }

    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["search", "list", "read", "write", "move", "delete"]
                },
                "query": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 200,
                    "description": "Search phrase or exact ID"
                },
                "regex": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 300,
                    "description": "Pattern without slashes over indexed text. Combine with semantic or keyword to rank matching evidence higher."
                },
                "ignoreCase": {
                    "type": "boolean",
                    "description": "Ignore case for regex, default true"
                },
                "semantic": {
                    "type": "array",
                    "items": {"type": "string", "minLength": 1, "maxLength": 1000},
                    "maxItems": 5,
                    "description": "Phrasings of what you are looking for (meaning-based)"
                },
                "keyword": {
                    "type": "array",
                    "items": {"type": "string", "minLength": 1, "maxLength": 200},
                    "maxItems": 5,
                    "description": "Exact terms: names, identifiers, dates, rare words"
                },
                "topK": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 20,
                    "description": "How many results to return"
                },
                "path": {
                    "type": "string",
                    "description": "list/read/write/move/delete: note or folder path"
                },
                "to": {"type": "string", "description": "move: destination path"},
                "content": {"type": "string", "description": "write: full Markdown"},
                "raw": {"type": "boolean", "description": "read: stored Markdown and version"},
                "version": {
                    "type": "string",
                    "description": "write/delete: version from a raw read"
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 50,
                    "description": "search: maximum results"
                }
            },
            "required": ["action"]
        })
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let output = self.execute(&args)?;
            Ok(ToolOutput::text(output.to_string()))
        })
    }
}
