use std::path::{Path, PathBuf};
use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::{Value, json};

use crate::record::RecordError;
use crate::record::db::{SaveRecordInput, SaveSetInput, SearchRecordsInput};
use crate::record::search::search_records;
use crate::record::store::{
    get_record, link_records, list_sets, save_record, save_set, unlink_records,
};
use crate::tools::{Tool, ToolError, ToolOutput, ToolRegistry};

pub struct RecordTool {
    data_dir: PathBuf,
}

impl RecordTool {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        RecordTool {
            data_dir: data_dir.into(),
        }
    }
}

pub fn register_record_tool(registry: &mut ToolRegistry, data_dir: &Path) -> Result<(), ToolError> {
    registry.register(Arc::new(RecordTool::new(data_dir)))
}

fn opt_string(args: &Value, key: &str) -> Result<Option<String>, RecordError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(RecordError::msg(format!("{key} must be a string"))),
    }
}

fn opt_bool(args: &Value, key: &str) -> Result<bool, RecordError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(value)) => Ok(*value),
        Some(_) => Err(RecordError::msg(format!("{key} must be a boolean"))),
    }
}

fn opt_int(args: &Value, key: &str) -> Result<Option<i64>, RecordError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(number)) if number.is_i64() || number.is_u64() => number
            .as_i64()
            .map(Some)
            .ok_or_else(|| RecordError::msg(format!("{key} must be a valid integer"))),
        Some(_) => Err(RecordError::msg(format!("{key} must be an integer"))),
    }
}

fn opt_strings(args: &Value, key: &str) -> Result<Option<Vec<String>>, RecordError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(items)) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let Some(text) = item.as_str() else {
                    return Err(RecordError::msg(format!(
                        "{key} must be an array of strings"
                    )));
                };
                out.push(text.to_owned());
            }
            Ok(Some(out))
        }
        Some(_) => Err(RecordError::msg(format!(
            "{key} must be an array of strings"
        ))),
    }
}

fn execute(data_dir: &Path, args: &Value) -> Result<Value, RecordError> {
    let action = args
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or("search");
    match action {
        "set_save" => {
            let Some(set) = opt_string(args, "set")? else {
                return Ok(json!({"error": "missing set"}));
            };
            let saved = save_set(
                data_dir,
                SaveSetInput {
                    name: set,
                    description: opt_string(args, "description")?,
                    tags: opt_strings(args, "tags")?,
                },
            )?;
            Ok(json!({"ok": true, "set": saved}))
        }
        "set_list" => Ok(json!({"sets": list_sets(data_dir)?})),
        "save" => {
            let saved = save_record(
                data_dir,
                SaveRecordInput {
                    record_ref: opt_string(args, "ref")?,
                    set: opt_string(args, "set")?,
                    identifier: opt_string(args, "identifier")?,
                    platform: opt_string(args, "platform")?,
                    title: opt_string(args, "title")?,
                    content: opt_string(args, "content")?,
                    context: opt_string(args, "context")?,
                    tags: opt_strings(args, "tags")?,
                    expected_updated_at: opt_string(args, "expectedUpdatedAt")?,
                },
            )?;
            let record = get_record(data_dir, &saved.record.record_ref, true)?;
            Ok(json!({"ok": true, "record": record}))
        }
        "get" => {
            let Some(reference) = opt_string(args, "ref")? else {
                return Ok(json!({"error": "missing ref"}));
            };
            let raw = opt_bool(args, "raw")?;
            match get_record(data_dir, &reference, !raw)? {
                Some(record) => Ok(json!({"ok": true, "record": record})),
                None => Ok(json!({"error": format!("record not found: {reference}")})),
            }
        }
        "search" => {
            let (total, records) = search_records(
                data_dir,
                &SearchRecordsInput {
                    q: opt_string(args, "q")?,
                    set: opt_string(args, "set")?,
                    tag: opt_string(args, "tag")?,
                    limit: opt_int(args, "limit")?,
                    offset: opt_int(args, "offset")?,
                },
            )?;
            let offset = opt_int(args, "offset")?.unwrap_or(0);
            let next = offset + records.len() as i64;
            let mut output = json!({"total": total, "records": records});
            if next < total {
                output["nextOffset"] = json!(next);
            }
            Ok(output)
        }
        "link" | "unlink" => {
            let (Some(from), Some(to), Some(link_type)) = (
                opt_string(args, "ref")?,
                opt_string(args, "to")?,
                opt_string(args, "type")?,
            ) else {
                return Ok(json!({"error": "link needs ref, to and type"}));
            };
            if action == "link" {
                link_records(data_dir, &from, &to, &link_type)?;
                Ok(json!({"ok": true, "from": from, "to": to, "type": link_type}))
            } else {
                let removed = unlink_records(data_dir, &from, &to, &link_type)?;
                Ok(json!({"ok": true, "removed": removed}))
            }
        }
        other => Ok(json!({"error": format!("unrecognized action: {other}")})),
    }
}

impl Tool for RecordTool {
    fn name(&self) -> &str {
        "record"
    }

    fn description(&self) -> String {
        "Reads and writes records. A set holds records and defines their tag vocabulary; set_save and set_list create and list one. \
         A record belongs to one set and carries one identifier, unique across every set, plus a title, Markdown content and context, \
         tags from that set, and typed links to other records. Creating needs set, identifier and title; an existing record cannot change its identifier. \
         Reading a record returns its neighbors complete and the todos that point at it; raw returns only that record for editing. \
         A todo may point to a record with set/identifier and reading it returns that record. \
         Archive with a tag from the set, not with a separate state. Actions: set_save, set_list, save, get, search, link, unlink."
            .to_owned()
    }

    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["set_save", "set_list", "save", "get", "search", "link", "unlink"],
                    "description": "Action to perform (default: search)"
                },
                "set": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 120,
                    "description": "Set name"
                },
                "description": {
                    "type": "string",
                    "maxLength": 1000,
                    "description": "What this set holds, for set_save"
                },
                "tags": {
                    "type": "array",
                    "items": {"type": "string", "minLength": 1, "maxLength": 40},
                    "maxItems": 40,
                    "description": "Replaces the whole list: the set's vocabulary in set_save, or the record's tags in save. Send every tag to keep; a tag still used by a record cannot leave the set."
                },
                "ref": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 320,
                    "description": "Record reference \"set/identifier\""
                },
                "raw": {
                    "type": "boolean",
                    "description": "With get: return only this record, without neighbors or todos, for editing"
                },
                "identifier": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 200,
                    "description": "Stable identifier for this entity, unique across sets and fixed after creation"
                },
                "platform": {
                    "type": "string",
                    "maxLength": 40,
                    "description": "Source system that issued the identifier, when relevant"
                },
                "title": {"type": "string", "minLength": 1, "maxLength": 200},
                "content": {
                    "type": "string",
                    "maxLength": 40000,
                    "description": "Durable Markdown: what changes what kou will do next time"
                },
                "context": {
                    "type": "string",
                    "maxLength": 40000,
                    "description": "Markdown with dated lines: open matters and what a reader needs to understand them"
                },
                "expectedUpdatedAt": {
                    "type": "string",
                    "description": "Update only if the record still has this updatedAt"
                },
                "q": {
                    "type": "string",
                    "maxLength": 200,
                    "description": "Search text in title, content, context or identifier"
                },
                "tag": {
                    "type": "string",
                    "maxLength": 40,
                    "description": "Filter by one tag"
                },
                "limit": {"type": "integer", "minimum": 1, "maximum": 50},
                "offset": {"type": "integer", "minimum": 0, "maximum": 9007199254740991i64},
                "to": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 320,
                    "description": "The other record reference \"set/identifier\""
                },
                "type": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 60,
                    "description": "Verified relationship from ref to target. Reuse an existing type with the same meaning"
                }
            }
        })
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let output = match execute(&self.data_dir, &args) {
                Ok(value) => value,
                Err(error) => json!({"error": error.to_string()}),
            };
            Ok(ToolOutput::text(output.to_string()))
        })
    }
}
