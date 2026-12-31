// Reusable implementation of the full `memory` tool surface: schema, action dispatch,
// validation and result shapes. The tool registry wrapper can delegate here.
use std::path::Path;

use serde_json::{Value, json};

use crate::memory::MemoryError;
use crate::memory::loader::MemoryOptions;
use crate::memory::notes::MemoryStore;
use crate::memory::search::embedder::Embedder;
use crate::memory::search::paths::search_paths_for;
use crate::memory::search::reranker::Reranker;
use crate::memory::search::tool::{execute_search_inputs, parse_search_query, search_inputs};
use crate::memory::templates::MemoryLimits;

pub const MEMORY_TOOL_DESCRIPTION: &str = "Your memory notes. Search with query, exact keyword terms, semantic phrasings or regex patterns. `list` browses a folder, `read` opens a note (raw for the stored Markdown and version), `write` creates or replaces it, `move` renames its path and `delete` removes it. Read before editing or deleting; pass the version when you have it.";

pub fn memory_tool_parameters() -> Value {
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

fn require_string(args: &Value, key: &str) -> Result<String, MemoryError> {
    opt_string(args, key)?.ok_or_else(|| MemoryError::invalid(format!("{key} is required")))
}

fn version_arg(args: &Value) -> Result<Option<String>, MemoryError> {
    let Some(version) = opt_string(args, "version")? else {
        return Ok(None);
    };
    let valid = version.len() == 64
        && version
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte));
    if !valid {
        return Err(MemoryError::invalid(
            "version must be 64 lowercase hex characters",
        ));
    }
    Ok(Some(version))
}

fn store(
    data_dir: &Path,
    opts: &MemoryOptions,
    limits: MemoryLimits,
) -> Result<MemoryStore, MemoryError> {
    MemoryStore::new(data_dir, opts, limits)
}

fn search_action(
    args: &Value,
    data_dir: &Path,
    opts: &MemoryOptions,
    embedder: Option<&dyn Embedder>,
    reranker: Option<&dyn Reranker>,
) -> Result<Value, MemoryError> {
    let mut query = parse_search_query(args)?;
    if query.top_k.is_none()
        && let Some(limit) = opt_u64(args, "limit")?
    {
        if !(1..=50).contains(&limit) {
            return Err(MemoryError::invalid(
                "limit must be an integer between 1 and 50",
            ));
        }
        query.top_k = Some(limit as usize);
    }
    let inputs = search_inputs(&query)?;
    let paths = search_paths_for(data_dir, opts);
    execute_search_inputs(&inputs, &paths, embedder, reranker)
}

/// Executes one `memory` tool call against the real store.
pub fn execute_memory_action(
    data_dir: &Path,
    opts: &MemoryOptions,
    limits: MemoryLimits,
    embedder: Option<&dyn Embedder>,
    reranker: Option<&dyn Reranker>,
    args: &Value,
) -> Result<Value, MemoryError> {
    let action = opt_string(args, "action")?.unwrap_or_default();
    match action.as_str() {
        "search" => search_action(args, data_dir, opts, embedder, reranker),
        "list" => {
            let path = opt_string(args, "path")?.unwrap_or_default();
            let list = store(data_dir, opts, limits)?.list(Some(&path))?;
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
        "read" => {
            let path = require_string(args, "path")?;
            let store = store(data_dir, opts, limits)?;
            if opt_bool(args, "raw")? == Some(true) {
                let raw = store.read_raw(&path)?;
                return Ok(json!({
                    "path": raw.path,
                    "content": raw.content,
                    "version": raw.version,
                }));
            }
            let note = store.read_note(&path)?;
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
        "write" => {
            let path = require_string(args, "path")?;
            let content = require_string(args, "content")?;
            let version = version_arg(args)?;
            let written =
                store(data_dir, opts, limits)?.write(&path, &content, version.as_deref())?;
            Ok(json!({
                "path": written.path,
                "version": written.version,
                "changed": written.changed,
            }))
        }
        "move" => {
            let path = require_string(args, "path")?;
            let to = require_string(args, "to")?;
            let moved = store(data_dir, opts, limits)?.move_note(&path, &to)?;
            Ok(json!({"ok": moved.ok, "path": moved.path, "moved": moved.moved}))
        }
        "delete" => {
            let path = require_string(args, "path")?;
            let version = version_arg(args)?;
            let deleted = store(data_dir, opts, limits)?.delete_note(&path, version.as_deref())?;
            Ok(json!({"ok": deleted.ok, "deleted": deleted.deleted}))
        }
        other => Err(MemoryError::invalid(format!("unknown action: {other}"))),
    }
}
