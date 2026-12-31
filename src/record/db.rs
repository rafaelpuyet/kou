use std::collections::HashMap;

use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;

use crate::record::RecordError;

pub const MAX_TITLE: usize = 200;
pub const MAX_TEXT: usize = 40_000;
const MAX_TAGS: usize = 40;
const MAX_TAG_CHARS: usize = 40;
const MAX_IDENTIFIER: usize = 200;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordSet {
    pub name: String,
    pub description: String,
    pub tags: Vec<String>,
    pub records: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordItem {
    #[serde(rename = "ref")]
    pub record_ref: String,
    pub set: String,
    pub identifier: String,
    pub platform: String,
    pub title: String,
    pub content: String,
    pub context: String,
    pub tags: Vec<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RecordLink {
    #[serde(rename = "type")]
    pub link_type: String,
    pub direction: String,
    pub record: RecordItem,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordTodo {
    pub id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub due: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RecordDetail {
    #[serde(flatten)]
    pub record: RecordItem,
    pub links: Vec<RecordLink>,
    pub todos: Vec<RecordTodo>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordSummary {
    #[serde(rename = "ref")]
    pub record_ref: String,
    pub set: String,
    pub title: String,
    pub tags: Vec<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default)]
pub struct SaveSetInput {
    pub name: String,
    pub description: Option<String>,
    pub tags: Option<Vec<String>>,
}

#[derive(Debug, Clone, Default)]
pub struct SaveRecordInput {
    pub record_ref: Option<String>,
    pub set: Option<String>,
    pub identifier: Option<String>,
    pub platform: Option<String>,
    pub title: Option<String>,
    pub content: Option<String>,
    pub context: Option<String>,
    pub tags: Option<Vec<String>>,
    pub expected_updated_at: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct SearchRecordsInput {
    pub q: Option<String>,
    pub set: Option<String>,
    pub tag: Option<String>,
    pub limit: Option<i64>,
    pub offset: Option<i64>,
}

pub(crate) struct SetRow {
    pub id: i64,
    pub name: String,
    pub description: String,
    pub created_at: String,
    pub updated_at: String,
}

pub(crate) struct RecordRow {
    pub id: i64,
    pub set_id: i64,
    pub set: String,
    pub identifier: String,
    pub platform: String,
    pub title: String,
    pub content: String,
    pub context: String,
    pub created_at: String,
    pub updated_at: String,
}

pub fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub(crate) fn format_ms(ms: i64) -> String {
    DateTime::from_timestamp_millis(ms)
        .unwrap_or_else(Utc::now)
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub(crate) fn parse_iso_ms(value: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|parsed| parsed.timestamp_millis())
}

pub fn clean_name(value: &str, label: &str) -> Result<String, RecordError> {
    let name = value.trim();
    if name.is_empty() {
        return Err(RecordError::msg(format!("{label} cannot be empty")));
    }
    if name.contains('/') {
        return Err(RecordError::msg(format!("{label} cannot contain \"/\"")));
    }
    if name.chars().count() > 120 {
        return Err(RecordError::msg(format!("{label} is too long")));
    }
    Ok(name.to_owned())
}

pub fn clean_identifier(value: &str) -> Result<String, RecordError> {
    let id = value.trim();
    if id.is_empty() {
        return Err(RecordError::msg("identifier cannot be empty"));
    }
    if id.contains('/') {
        return Err(RecordError::msg("identifier cannot contain \"/\""));
    }
    if id.chars().count() > MAX_IDENTIFIER {
        return Err(RecordError::msg("identifier is too long"));
    }
    Ok(id.to_owned())
}

pub fn clean_tags(tags: &[String]) -> Result<Vec<String>, RecordError> {
    let mut out = Vec::new();
    let mut seen = Vec::new();
    for raw in tags {
        let tag = raw.trim();
        if tag.is_empty() {
            continue;
        }
        if tag.contains('/') {
            return Err(RecordError::msg("a tag cannot contain \"/\""));
        }
        if tag.chars().count() > MAX_TAG_CHARS {
            return Err(RecordError::msg(format!("tag \"{tag}\" is too long")));
        }
        let key = tag.to_lowercase();
        if seen.contains(&key) {
            continue;
        }
        seen.push(key);
        out.push(tag.to_owned());
    }
    if out.len() > MAX_TAGS {
        return Err(RecordError::msg(format!(
            "a set holds at most {MAX_TAGS} tags"
        )));
    }
    Ok(out)
}

pub fn record_ref(set: &str, identifier: &str) -> String {
    format!("{set}/{identifier}")
}

pub fn parse_record_ref(value: &str) -> Result<(String, String), RecordError> {
    let value = value.trim();
    let Some(slash) = value.find('/') else {
        return Err(RecordError::msg("a record reference is \"set/identifier\""));
    };
    if slash == 0 || slash + 1 == value.len() {
        return Err(RecordError::msg("a record reference is \"set/identifier\""));
    }
    let set = &value[..slash];
    let identifier = &value[slash + 1..];
    if set.contains('/') || identifier.contains('/') {
        return Err(RecordError::msg("a record reference is \"set/identifier\""));
    }
    Ok((set.to_owned(), identifier.to_owned()))
}

pub(crate) const SELECT_RECORD: &str = "SELECT r.id, r.set_id, s.name AS set_name, r.identifier, r.platform, \
    r.title, r.content, r.context, r.created_at, r.updated_at \
    FROM records r JOIN sets s ON s.id = r.set_id";

fn set_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<SetRow> {
    Ok(SetRow {
        id: row.get(0)?,
        name: row.get(1)?,
        description: row.get(2)?,
        created_at: row.get(3)?,
        updated_at: row.get(4)?,
    })
}

pub(crate) fn record_row_mapper(row: &rusqlite::Row<'_>) -> rusqlite::Result<RecordRow> {
    Ok(RecordRow {
        id: row.get(0)?,
        set_id: row.get(1)?,
        set: row.get(2)?,
        identifier: row.get(3)?,
        platform: row.get(4)?,
        title: row.get(5)?,
        content: row.get(6)?,
        context: row.get(7)?,
        created_at: row.get(8)?,
        updated_at: row.get(9)?,
    })
}

pub(crate) fn tags_of(db: &Connection, set_id: i64) -> Result<Vec<String>, RecordError> {
    let mut statement = db.prepare("SELECT tag FROM set_tags WHERE set_id = ?1 ORDER BY tag")?;
    let rows = statement.query_map([set_id], |row| row.get::<_, String>(0))?;
    let mut tags = Vec::new();
    for row in rows {
        tags.push(row?);
    }
    Ok(tags)
}

pub(crate) fn record_tags(db: &Connection, record_id: i64) -> Result<Vec<String>, RecordError> {
    let mut statement =
        db.prepare("SELECT tag FROM record_tags WHERE record_id = ?1 ORDER BY tag")?;
    let rows = statement.query_map([record_id], |row| row.get::<_, String>(0))?;
    let mut tags = Vec::new();
    for row in rows {
        tags.push(row?);
    }
    Ok(tags)
}

pub(crate) fn set_from_row(db: &Connection, row: &SetRow) -> Result<RecordSet, RecordError> {
    let records: i64 = db.query_row(
        "SELECT COUNT(*) FROM records WHERE set_id = ?1",
        [row.id],
        |value| value.get(0),
    )?;
    Ok(RecordSet {
        name: row.name.clone(),
        description: row.description.clone(),
        tags: tags_of(db, row.id)?,
        records,
        created_at: row.created_at.clone(),
        updated_at: row.updated_at.clone(),
    })
}

pub(crate) fn record_from_row(db: &Connection, row: &RecordRow) -> Result<RecordItem, RecordError> {
    Ok(RecordItem {
        record_ref: record_ref(&row.set, &row.identifier),
        set: row.set.clone(),
        identifier: row.identifier.clone(),
        platform: row.platform.clone(),
        title: row.title.clone(),
        content: row.content.clone(),
        context: row.context.clone(),
        tags: record_tags(db, row.id)?,
        created_at: row.created_at.clone(),
        updated_at: row.updated_at.clone(),
    })
}

pub(crate) fn find_set_row(db: &Connection, name: &str) -> Result<Option<SetRow>, RecordError> {
    Ok(db
        .query_row(
            "SELECT id, name, description, created_at, updated_at FROM sets WHERE name = ?1 COLLATE NOCASE",
            [name],
            set_row,
        )
        .optional()?)
}

pub(crate) fn set_row_by_id(db: &Connection, id: i64) -> Result<SetRow, RecordError> {
    Ok(db.query_row(
        "SELECT id, name, description, created_at, updated_at FROM sets WHERE id = ?1",
        [id],
        set_row,
    )?)
}

pub(crate) fn resolve_set(db: &Connection, name: &str) -> Result<SetRow, RecordError> {
    find_set_row(db, name.trim())?.ok_or_else(|| RecordError::msg(format!("set not found: {name}")))
}

pub(crate) fn find_record_row(
    db: &Connection,
    reference: &str,
) -> Result<Option<RecordRow>, RecordError> {
    let (set, identifier) = parse_record_ref(reference)?;
    let sql = format!(
        "{SELECT_RECORD} WHERE s.name = ?1 COLLATE NOCASE AND r.identifier = ?2 COLLATE NOCASE"
    );
    Ok(db
        .query_row(&sql, params![set, identifier], record_row_mapper)
        .optional()?)
}

pub(crate) fn record_row_by_id(db: &Connection, id: i64) -> Result<RecordRow, RecordError> {
    let sql = format!("{SELECT_RECORD} WHERE r.id = ?1");
    Ok(db.query_row(&sql, [id], record_row_mapper)?)
}

pub(crate) fn validate_tags(
    db: &Connection,
    set_id: i64,
    tags: &[String],
) -> Result<Vec<String>, RecordError> {
    let clean = clean_tags(tags)?;
    for tag in &clean {
        let found: Option<i64> = db
            .query_row(
                "SELECT 1 FROM set_tags WHERE set_id = ?1 AND tag = ?2 COLLATE NOCASE",
                params![set_id, tag],
                |row| row.get(0),
            )
            .optional()?;
        if found.is_none() {
            return Err(RecordError::msg(format!(
                "tag \"{tag}\" is not in this set's vocabulary"
            )));
        }
    }
    Ok(clean)
}

pub(crate) fn resolve_todo_refs_map(
    db: &Connection,
    identifiers: &[(String, String)],
) -> Result<HashMap<String, String>, RecordError> {
    let mut resolved = HashMap::new();
    let mut find = db.prepare(
        "SELECT s.name, r.identifier FROM records r JOIN sets s ON s.id = r.set_id \
         WHERE r.identifier = ?1 COLLATE NOCASE",
    )?;
    for (reference, identifier) in identifiers {
        let row = if identifier.is_empty() {
            None
        } else {
            find.query_row([identifier], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .optional()?
        };
        let value = match row {
            Some((set, identifier)) => record_ref(&set, &identifier),
            None => reference.clone(),
        };
        resolved.insert(reference.clone(), value);
    }
    Ok(resolved)
}
