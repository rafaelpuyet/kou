use std::collections::{BTreeMap, HashSet, VecDeque};
use std::fs;
use std::path::{Component, Path, PathBuf};

use serde::Serialize;

use crate::manual::ManualError;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ManualDoc {
    pub id: String,
    pub kind: String,
    pub state: String,
    pub route: String,
    pub since: String,
    pub version: i64,
    pub requires: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub covers: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub does_not_cover: Option<String>,
    pub body: String,
    pub file: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Omitted {
    pub id: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Closure {
    pub documents: Vec<ManualDoc>,
    pub omitted: Vec<Omitted>,
}

pub const DEPTH_LIMIT: usize = 6;

pub type Docs = BTreeMap<String, ManualDoc>;

pub fn manual_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("manual").join("docs")
}

pub fn segments(route: &str) -> Vec<String> {
    route
        .split('>')
        .map(str::trim)
        .filter(|segment| !segment.is_empty())
        .map(str::to_owned)
        .collect()
}

enum FieldValue {
    Text(String),
    List(Vec<String>),
}

fn unquote(value: &str) -> String {
    let trimmed = value.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        return trimmed[1..trimmed.len() - 1].to_owned();
    }
    trimmed.to_owned()
}

fn parse_int_prefix(value: &str) -> Option<i64> {
    let trimmed = value.trim();
    let bytes = trimmed.as_bytes();
    let mut index = 0;
    if index < bytes.len() && (bytes[index] == b'+' || bytes[index] == b'-') {
        index += 1;
    }
    let start = index;
    while index < bytes.len() && bytes[index].is_ascii_digit() {
        index += 1;
    }
    if index == start {
        return None;
    }
    trimmed[..index].parse::<i64>().ok()
}

pub fn parse_doc(raw: &str, file: &str) -> Result<ManualDoc, ManualError> {
    let stripped = raw.strip_prefix('\u{feff}').unwrap_or(raw);
    let normalized = stripped.replace("\r\n", "\n");
    if !normalized.starts_with("---\n") {
        return Err(ManualError::msg(format!(
            "manual document without front matter: {file}"
        )));
    }
    let rest = &normalized[4..];
    let Some(end) = rest.find("\n---\n") else {
        return Err(ManualError::msg(format!(
            "manual document without front matter: {file}"
        )));
    };
    let header = &rest[..end];
    let body = &rest[end + 5..];
    let mut fields: BTreeMap<String, FieldValue> = BTreeMap::new();
    for line in header.split('\n') {
        let Some(at) = line.find(':') else {
            continue;
        };
        let key = line[..at].trim().to_owned();
        let value = line[at + 1..].trim();
        let parsed = if value.starts_with('[') && value.ends_with(']') {
            let inner = &value[1..value.len() - 1];
            FieldValue::List(
                inner
                    .split(',')
                    .map(unquote)
                    .filter(|item| !item.is_empty())
                    .collect(),
            )
        } else {
            FieldValue::Text(unquote(value))
        };
        fields.insert(key, parsed);
    }
    let text = |key: &str| match fields.get(key) {
        Some(FieldValue::Text(value)) => value.clone(),
        _ => String::new(),
    };
    let list = |key: &str| match fields.get(key) {
        Some(FieldValue::List(value)) => value.clone(),
        _ => Vec::new(),
    };
    let id = text("id");
    if id.is_empty() {
        return Err(ManualError::msg(format!(
            "manual document without id: {file}"
        )));
    }
    let kind = if text("kind") == "situation" {
        "situation"
    } else {
        "info"
    };
    let version_text = text("version");
    let version = if version_text.is_empty() {
        1
    } else {
        parse_int_prefix(&version_text).unwrap_or(1)
    };
    let state_text = text("state");
    let covers = text("covers");
    let does_not_cover = text("does_not_cover");
    Ok(ManualDoc {
        id,
        kind: kind.to_owned(),
        state: if state_text.is_empty() {
            "current".to_owned()
        } else {
            state_text
        },
        route: text("route"),
        since: text("since"),
        version,
        requires: list("requires"),
        covers: (!covers.is_empty()).then_some(covers),
        does_not_cover: (!does_not_cover.is_empty()).then_some(does_not_cover),
        body: body.trim().to_owned(),
        file: file.to_owned(),
    })
}

fn quote(value: &str) -> String {
    format!("\"{}\"", value.replace('"', "'").replace('\n', " "))
}

pub fn serialize_doc(doc: &ManualDoc) -> String {
    let mut lines = vec!["---".to_owned()];
    lines.push(format!("id: {}", doc.id));
    lines.push(format!("kind: {}", doc.kind));
    lines.push(format!("state: {}", doc.state));
    lines.push(format!("route: {}", doc.route));
    lines.push(format!("since: {}", doc.since));
    lines.push(format!("version: {}", doc.version));
    if let Some(covers) = &doc.covers {
        lines.push(format!("covers: {}", quote(covers)));
    }
    if let Some(does_not_cover) = &doc.does_not_cover {
        lines.push(format!("does_not_cover: {}", quote(does_not_cover)));
    }
    lines.push(format!("requires: [{}]", doc.requires.join(", ")));
    lines.push("---".to_owned());
    format!("{}\n{}\n", lines.join("\n"), doc.body)
}

pub fn load_docs(data_dir: &Path) -> Result<Docs, ManualError> {
    let dir = manual_dir(data_dir);
    let Ok(entries) = fs::read_dir(&dir) else {
        return Ok(BTreeMap::new());
    };
    let mut names: Vec<String> = entries
        .filter_map(Result::ok)
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .filter(|name| name.ends_with(".md"))
        .collect();
    names.sort();
    let mut docs = BTreeMap::new();
    for file in names {
        let bytes = fs::read(dir.join(&file))?;
        let raw = String::from_utf8_lossy(&bytes);
        let doc = parse_doc(&raw, &file)?;
        docs.insert(doc.id.clone(), doc);
    }
    Ok(docs)
}

fn target_path(dir: &Path, file: &str) -> Result<PathBuf, ManualError> {
    let mut components = Path::new(file).components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(name)), None) => Ok(dir.join(name)),
        _ => Err(ManualError::msg(
            "manual document path escapes the docs folder",
        )),
    }
}

pub fn save_doc(data_dir: &Path, doc: &ManualDoc) -> Result<(), ManualError> {
    let dir = manual_dir(data_dir);
    let target = target_path(&dir, &doc.file)?;
    crate::atomic::write_atomic(&target, &serialize_doc(doc))?;
    Ok(())
}

pub fn remove_doc(data_dir: &Path, doc: &ManualDoc) -> Result<(), ManualError> {
    let dir = manual_dir(data_dir);
    let target = target_path(&dir, &doc.file)?;
    fs::remove_file(target)?;
    Ok(())
}

pub fn render(doc: &ManualDoc) -> String {
    let since = if doc.since.is_empty() {
        String::new()
    } else {
        format!("@{}", doc.since)
    };
    format!("=== {}{} ({}) ===\n{}", doc.id, since, doc.route, doc.body)
}

pub fn closure(docs: &Docs, id: &str, limit: usize) -> Closure {
    let mut documents = Vec::new();
    let mut seen = HashSet::new();
    let mut omitted = Vec::new();
    let mut queue: VecDeque<(String, usize)> = VecDeque::new();
    queue.push_back((id.to_owned(), 0));
    while let Some((next_id, depth)) = queue.pop_front() {
        let Some(doc) = docs.get(&next_id) else {
            omitted.push(Omitted {
                id: next_id,
                reason: "not found".to_owned(),
            });
            continue;
        };
        if seen.contains(&doc.id) {
            continue;
        }
        if doc.state != "current" {
            omitted.push(Omitted {
                id: doc.id.clone(),
                reason: format!("state {}", doc.state),
            });
            continue;
        }
        if depth > limit {
            omitted.push(Omitted {
                id: doc.id.clone(),
                reason: "depth".to_owned(),
            });
            continue;
        }
        seen.insert(doc.id.clone());
        documents.push(doc.clone());
        for required in &doc.requires {
            if !seen.contains(required) {
                queue.push_back((required.clone(), depth + 1));
            }
        }
    }
    Closure { documents, omitted }
}

pub fn referrers(docs: &Docs, id: &str) -> Vec<String> {
    docs.values()
        .filter(|doc| doc.id != id && doc.requires.iter().any(|required| required.as_str() == id))
        .map(|doc| doc.id.clone())
        .collect()
}
