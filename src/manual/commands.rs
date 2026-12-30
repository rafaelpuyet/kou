use std::collections::BTreeSet;

use serde_json::{Value, json};

use crate::manual::input::{
    check_doc_id, check_len, opt_bool, opt_string, opt_strings, opt_version, req_string,
};
use crate::manual::rules::write_reasons;
use crate::manual::store::{
    DEPTH_LIMIT, ManualDoc, closure, load_docs, referrers, remove_doc, render, save_doc, segments,
};
use crate::manual::tools::ManualContext;
use crate::manual::{ManualError, manual_search, search_inputs};
use crate::tools::ToolError;

fn fail(error: ManualError) -> ToolError {
    ToolError::Failed(error.to_string())
}

fn execute_list(ctx: &ManualContext, args: &Value) -> Result<Value, ToolError> {
    let path = opt_string(args, "path")?.unwrap_or_default();
    if path.chars().count() > 200 {
        return Err(ToolError::Failed("path is too long".to_owned()));
    }
    let docs = load_docs(&ctx.data_dir).map_err(fail)?;
    let at = segments(&path).join(" > ");
    let depth = if at.is_empty() {
        0
    } else {
        segments(&at).len()
    };
    let mut folders: Vec<(String, usize)> = Vec::new();
    let mut documents = Vec::new();
    for doc in docs.values() {
        let parts = segments(&doc.route);
        let folder = if parts.is_empty() {
            String::new()
        } else {
            parts[..parts.len() - 1].join(" > ")
        };
        if folder == at {
            documents.push(json!({
                "id": doc.id,
                "kind": doc.kind,
                "covers": doc.covers.clone().unwrap_or_default(),
                "doesNotCover": doc.does_not_cover.clone().unwrap_or_default(),
            }));
            continue;
        }
        if !at.is_empty() && !folder.starts_with(&format!("{at} > ")) {
            continue;
        }
        let take = (depth + 1).min(parts.len());
        let name = parts[..take].join(" > ");
        if let Some(entry) = folders.iter_mut().find(|(path, _)| path == &name) {
            entry.1 += 1;
        } else {
            folders.push((name, 1));
        }
    }
    if !at.is_empty() && folders.is_empty() && documents.is_empty() {
        return Err(ToolError::Failed(format!("nothing in the manual at {at}")));
    }
    let folder_values: Vec<Value> = folders
        .iter()
        .map(|(path, count)| json!({"path": path, "documents": count}))
        .collect();
    let mut output = json!({
        "path": if at.is_empty() { "/" } else { &at },
        "folders": folder_values,
        "documents": documents,
        "total": docs.len(),
    });
    if folders.is_empty() && at.is_empty() && docs.is_empty() {
        output["note"] =
            json!("the manual is empty: write the first document with manual (action write)");
    }
    Ok(output)
}

fn execute_read(ctx: &ManualContext, args: &Value) -> Result<Value, ToolError> {
    let id = req_string(args, "id")?;
    check_len(&id, "id", 120)?;
    let raw = opt_bool(args, "raw")?;
    let docs = load_docs(&ctx.data_dir).map_err(fail)?;
    let Some(doc) = docs.get(&id) else {
        return Err(ToolError::Failed(format!("no document {id}")));
    };
    if raw {
        return Ok(json!({
            "id": doc.id,
            "version": doc.version,
            "kind": doc.kind,
            "route": doc.route,
            "requires": doc.requires,
            "covers": doc.covers.clone().unwrap_or_default(),
            "doesNotCover": doc.does_not_cover.clone().unwrap_or_default(),
            "body": doc.body,
        }));
    }
    let result = closure(&docs, &doc.id, DEPTH_LIMIT);
    let text = result
        .documents
        .iter()
        .map(render)
        .collect::<Vec<_>>()
        .join("\n\n");
    let documents: Vec<&str> = result
        .documents
        .iter()
        .map(|item| item.id.as_str())
        .collect();
    let complete = result.omitted.is_empty();
    let mut output = json!({
        "id": doc.id,
        "version": doc.version,
        "documents": documents,
        "complete": complete,
        "text": text,
        "omitted": result.omitted,
    });
    if !complete {
        output["note"] = json!(
            "the closure is incomplete: do not answer from this text. Read the omitted documents, or ask for what is missing."
        );
    }
    Ok(output)
}

fn execute_write(ctx: &ManualContext, args: &Value) -> Result<Value, ToolError> {
    let id = req_string(args, "id")?;
    check_doc_id(&id)?;
    let route = req_string(args, "route")?;
    check_len(&route, "route", 200)?;
    let body = req_string(args, "body")?;
    check_len(&body, "body", 20_000)?;
    let kind = opt_string(args, "kind")?.unwrap_or_else(|| "info".to_owned());
    if kind != "info" && kind != "situation" {
        return Err(ToolError::Failed(
            "kind must be info or situation".to_owned(),
        ));
    }
    let covers = opt_string(args, "covers")?;
    let does_not_cover = opt_string(args, "doesNotCover")?;
    for (value, label) in [(&covers, "covers"), (&does_not_cover, "doesNotCover")] {
        if let Some(text) = value
            && text.chars().count() > 400
        {
            return Err(ToolError::Failed(format!("{label} is too long")));
        }
    }
    let requires = opt_strings(args, "requires")?;
    let allow_drop = opt_strings(args, "allowDrop")?;
    let version = opt_version(args)?;
    if kind == "situation" && covers.as_deref().map(str::trim).unwrap_or("").is_empty() {
        return Err(ToolError::Failed(
            "a situation needs covers: the line that says when it applies".to_owned(),
        ));
    }
    if segments(&route).len() < 2 {
        return Err(ToolError::Failed(
            "the route needs at least 'category > name'".to_owned(),
        ));
    }
    let _guard = crate::manual::tools::lock_fs();
    let docs = load_docs(&ctx.data_dir).map_err(fail)?;
    let current = docs.get(&id).cloned();
    let file = current
        .as_ref()
        .map(|doc| doc.file.clone())
        .unwrap_or_else(|| format!("{}.md", id.to_lowercase()));
    let next = ManualDoc {
        id,
        kind,
        state: current
            .as_ref()
            .map(|doc| doc.state.clone())
            .unwrap_or_else(|| "current".to_owned()),
        route,
        since: current
            .as_ref()
            .map(|doc| doc.since.clone())
            .unwrap_or_else(|| chrono::Utc::now().format("%Y-%m-%d").to_string()),
        version: current.as_ref().map(|doc| doc.version).unwrap_or(0) + 1,
        requires,
        covers: covers.map(|value| value.trim().to_owned()),
        does_not_cover: does_not_cover.map(|value| value.trim().to_owned()),
        body: body.trim().to_owned(),
        file,
    };
    let reasons = write_reasons(&docs, &next, version, &allow_drop);
    if !reasons.is_empty() {
        return Err(ToolError::Failed(format!(
            "refused: {}",
            reasons.join("; ")
        )));
    }
    save_doc(&ctx.data_dir, &next).map_err(fail)?;
    Ok(json!({
        "ok": true,
        "id": next.id,
        "version": next.version,
        "route": next.route,
    }))
}

fn execute_move(ctx: &ManualContext, args: &Value) -> Result<Value, ToolError> {
    let id = req_string(args, "id")?;
    check_len(&id, "id", 120)?;
    let route = req_string(args, "route")?;
    check_len(&route, "route", 200)?;
    let version = opt_version(args)?;
    let _guard = crate::manual::tools::lock_fs();
    let docs = load_docs(&ctx.data_dir).map_err(fail)?;
    let Some(mut doc) = docs.get(&id).cloned() else {
        return Err(ToolError::Failed(format!("no document {id}")));
    };
    if let Some(expected) = version
        && doc.version != expected
    {
        return Err(ToolError::Failed(format!(
            "stale version: the document is at {}, not {expected}",
            doc.version
        )));
    }
    let target = segments(&route);
    if target.len() < 2 {
        return Err(ToolError::Failed(
            "the route needs at least 'category > name'".to_owned(),
        ));
    }
    let categories: BTreeSet<String> = docs
        .values()
        .filter_map(|entry| segments(&entry.route).into_iter().next())
        .collect();
    if !categories.contains(&target[0]) {
        return Err(ToolError::Failed(format!(
            "no category {}: create the document there instead, or use an existing category",
            target[0]
        )));
    }
    doc.route = route;
    doc.version += 1;
    save_doc(&ctx.data_dir, &doc).map_err(fail)?;
    Ok(json!({"ok": true, "id": doc.id, "route": doc.route, "version": doc.version}))
}

fn execute_delete(ctx: &ManualContext, args: &Value) -> Result<Value, ToolError> {
    let id = req_string(args, "id")?;
    check_len(&id, "id", 120)?;
    let version = opt_version(args)?;
    let _guard = crate::manual::tools::lock_fs();
    let docs = load_docs(&ctx.data_dir).map_err(fail)?;
    let Some(doc) = docs.get(&id) else {
        return Err(ToolError::Failed(format!("no document {id}")));
    };
    if let Some(expected) = version
        && doc.version != expected
    {
        return Err(ToolError::Failed(format!(
            "stale version: the document is at {}, not {expected}",
            doc.version
        )));
    }
    let used = referrers(&docs, &doc.id);
    if !used.is_empty() {
        return Err(ToolError::Failed(format!(
            "refused: {} still require {}; repair them first",
            used.join(", "),
            doc.id
        )));
    }
    remove_doc(&ctx.data_dir, doc).map_err(fail)?;
    Ok(json!({"ok": true, "deleted": doc.id}))
}

fn execute_search(ctx: &ManualContext, args: &Value) -> Result<Value, ToolError> {
    let input = search_inputs(args).map_err(fail)?;
    let results = manual_search(&ctx.data_dir, ctx.embedder.as_deref(), &input).map_err(fail)?;
    Ok(json!({"results": results}))
}

pub(crate) fn dispatch(ctx: &ManualContext, verb: &str, args: &Value) -> Result<Value, ToolError> {
    match verb {
        "manual_list" => execute_list(ctx, args),
        "manual_search" => execute_search(ctx, args),
        "manual_read" => execute_read(ctx, args),
        "manual_write" => execute_write(ctx, args),
        "manual_move" => execute_move(ctx, args),
        "manual_delete" => execute_delete(ctx, args),
        other => Err(ToolError::Failed(format!("unknown action: {other}"))),
    }
}
