use std::collections::{HashMap, HashSet};
use std::path::Path;

use rusqlite::{Connection, OptionalExtension, params};

use crate::record::RecordError;
use crate::record::db::{
    MAX_TEXT, MAX_TITLE, RecordDetail, RecordLink, RecordRow, RecordSet, SELECT_RECORD,
    SaveRecordInput, SaveSetInput, clean_identifier, clean_name, clean_tags, find_record_row,
    find_set_row, format_ms, now_iso, parse_iso_ms, parse_record_ref, record_from_row,
    record_row_by_id, record_row_mapper, record_tags, resolve_set, resolve_todo_refs_map,
    set_from_row, set_row_by_id, tags_of, validate_tags,
};
use crate::storage::open_db;

pub fn save_set(data_dir: &Path, input: SaveSetInput) -> Result<RecordSet, RecordError> {
    let name = clean_name(&input.name, "set name")?;
    let mut db = open_db(data_dir)?;
    let tx = db.transaction()?;
    let now = now_iso();
    let existing = find_set_row(&tx, &name)?;
    let id = match existing {
        None => {
            let description = input.description.as_deref().unwrap_or("").trim();
            tx.execute(
                "INSERT INTO sets(name, description, created_at, updated_at) VALUES(?1, ?2, ?3, ?4)",
                params![name, description, now, now],
            )?;
            tx.last_insert_rowid()
        }
        Some(existing) => {
            let description = match input.description {
                Some(value) => value.trim().to_owned(),
                None => existing.description.clone(),
            };
            tx.execute(
                "UPDATE sets SET description = ?1, updated_at = ?2 WHERE id = ?3",
                params![description, now, existing.id],
            )?;
            existing.id
        }
    };
    if let Some(tags) = &input.tags {
        let next = clean_tags(tags)?;
        let current = tags_of(&tx, id)?;
        let removed: Vec<&String> = current
            .iter()
            .filter(|tag| {
                !next
                    .iter()
                    .any(|value| value.to_lowercase() == tag.to_lowercase())
            })
            .collect();
        for tag in removed {
            let used: Option<i64> = tx
                .query_row(
                    "SELECT 1 FROM record_tags rt JOIN records r ON r.id = rt.record_id \
                     WHERE r.set_id = ?1 AND rt.tag = ?2 COLLATE NOCASE",
                    params![id, tag],
                    |row| row.get(0),
                )
                .optional()?;
            if used.is_some() {
                return Err(RecordError::msg(format!(
                    "tag \"{tag}\" is in use by a record in this set"
                )));
            }
        }
        tx.execute("DELETE FROM set_tags WHERE set_id = ?1", [id])?;
        for tag in &next {
            tx.execute(
                "INSERT INTO set_tags(set_id, tag) VALUES(?1, ?2)",
                params![id, tag],
            )?;
        }
    }
    let saved = set_from_row(&tx, &set_row_by_id(&tx, id)?)?;
    tx.commit()?;
    Ok(saved)
}

pub fn list_sets(data_dir: &Path) -> Result<Vec<RecordSet>, RecordError> {
    let db = open_db(data_dir)?;
    let mut statement = db.prepare(
        "SELECT id, name, description, created_at, updated_at FROM sets ORDER BY name COLLATE NOCASE",
    )?;
    let rows = statement.query_map([], |row| {
        Ok(crate::record::db::SetRow {
            id: row.get(0)?,
            name: row.get(1)?,
            description: row.get(2)?,
            created_at: row.get(3)?,
            updated_at: row.get(4)?,
        })
    })?;
    let mut sets = Vec::new();
    for row in rows {
        sets.push(set_from_row(&db, &row?)?);
    }
    Ok(sets)
}

pub fn get_set(data_dir: &Path, name: &str) -> Result<Option<RecordSet>, RecordError> {
    let db = open_db(data_dir)?;
    match find_set_row(&db, name.trim())? {
        Some(row) => Ok(Some(set_from_row(&db, &row)?)),
        None => Ok(None),
    }
}

pub fn save_record(data_dir: &Path, input: SaveRecordInput) -> Result<RecordDetail, RecordError> {
    let db = open_db(data_dir)?;
    let now = now_iso();
    let row = match &input.record_ref {
        None => create_record(&db, &input, &now)?,
        Some(reference) => update_record(&db, &input, reference, &now)?,
    };
    detail_from_row(&db, &row, true)
}

fn create_record(
    db: &Connection,
    input: &SaveRecordInput,
    now: &str,
) -> Result<RecordRow, RecordError> {
    let (Some(set_name), Some(identifier)) = (&input.set, &input.identifier) else {
        return Err(RecordError::msg(
            "creating a record needs set and identifier",
        ));
    };
    let Some(title) = &input.title else {
        return Err(RecordError::msg("creating a record needs a title"));
    };
    if title.trim().is_empty() {
        return Err(RecordError::msg("creating a record needs a title"));
    }
    if title.chars().count() > MAX_TITLE {
        return Err(RecordError::msg("title is too long"));
    }
    let set = resolve_set(db, set_name)?;
    let identifier = clean_identifier(identifier)?;
    let tags = match &input.tags {
        Some(tags) => Some(validate_tags(db, set.id, tags)?),
        None => None,
    };
    let duplicate_sql = format!("{SELECT_RECORD} WHERE r.identifier = ?1 COLLATE NOCASE");
    let duplicate = db
        .query_row(&duplicate_sql, [&identifier], record_row_mapper)
        .optional()?;
    if let Some(duplicate) = duplicate {
        return Err(RecordError::msg(format!(
            "identifier \"{identifier}\" already belongs to {}/{}",
            duplicate.set, duplicate.identifier
        )));
    }
    db.execute(
        "INSERT INTO records(set_id, identifier, platform, title, content, context, created_at, updated_at)
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
        params![
            set.id,
            identifier,
            input.platform.as_deref().unwrap_or("").trim(),
            title.trim(),
            input.content.as_deref().unwrap_or(""),
            input.context.as_deref().unwrap_or(""),
            now,
        ],
    )?;
    let row = record_row_by_id(db, db.last_insert_rowid())?;
    if let Some(tags) = tags {
        for tag in &tags {
            db.execute(
                "INSERT INTO record_tags(record_id, tag) VALUES(?1, ?2)",
                params![row.id, tag],
            )?;
        }
    }
    Ok(row)
}

fn update_record(
    db: &Connection,
    input: &SaveRecordInput,
    reference: &str,
    now: &str,
) -> Result<RecordRow, RecordError> {
    let current = find_record_row(db, reference)?
        .ok_or_else(|| RecordError::msg(format!("record not found: {reference}")))?;
    if let Some(expected) = &input.expected_updated_at
        && &current.updated_at != expected
    {
        return Err(RecordError::msg(
            "Read the record again. It changed since the supplied updatedAt.",
        ));
    }
    let mut set_id = current.set_id;
    if let Some(set_name) = &input.set
        && set_name.trim().to_lowercase() != current.set.to_lowercase()
    {
        let target = resolve_set(db, set_name)?;
        let tags = match &input.tags {
            Some(tags) => tags.clone(),
            None => record_tags(db, current.id)?,
        };
        validate_tags(db, target.id, &tags)?;
        set_id = target.id;
    }
    if let Some(identifier) = &input.identifier
        && identifier.trim().to_lowercase() != current.identifier.to_lowercase()
    {
        return Err(RecordError::msg(
            "a record cannot change its identifier; create one with the correct key, link it, and mark this one with a tag",
        ));
    }
    let title = match &input.title {
        Some(value) => value.trim().to_owned(),
        None => current.title.clone(),
    };
    if title.is_empty() {
        return Err(RecordError::msg("title cannot be empty"));
    }
    if title.chars().count() > MAX_TITLE {
        return Err(RecordError::msg("title is too long"));
    }
    for value in [&input.content, &input.context] {
        if let Some(text) = value
            && text.chars().count() > MAX_TEXT
        {
            return Err(RecordError::msg("content or context is too long"));
        }
    }
    if let Some(tags) = &input.tags {
        validate_tags(db, set_id, tags)?;
    }
    let stamp = match parse_iso_ms(&current.updated_at) {
        Some(previous) if parse_iso_ms(now).is_some_and(|now| now <= previous) => {
            format_ms(previous + 1)
        }
        _ => now.to_owned(),
    };
    let tx = db.unchecked_transaction()?;
    tx.execute(
        "UPDATE records SET set_id = ?1, title = ?2, platform = ?3, content = ?4, context = ?5, updated_at = ?6 WHERE id = ?7",
        params![
            set_id,
            title,
            input
                .platform
                .as_deref()
                .map(str::trim)
                .unwrap_or(&current.platform),
            input.content.as_deref().unwrap_or(&current.content),
            input.context.as_deref().unwrap_or(&current.context),
            stamp,
            current.id,
        ],
    )?;
    if let Some(tags) = &input.tags {
        tx.execute("DELETE FROM record_tags WHERE record_id = ?1", [current.id])?;
        for tag in clean_tags(tags)? {
            tx.execute(
                "INSERT INTO record_tags(record_id, tag) VALUES(?1, ?2)",
                params![current.id, tag],
            )?;
        }
    }
    tx.commit()?;
    record_row_by_id(db, current.id)
}

fn detail_from_row(
    db: &Connection,
    row: &RecordRow,
    with_links: bool,
) -> Result<RecordDetail, RecordError> {
    let base = record_from_row(db, row)?;
    if !with_links {
        return Ok(RecordDetail {
            record: base,
            links: Vec::new(),
            todos: Vec::new(),
        });
    }
    let mut statement = db.prepare(
        "SELECT r.id, r.set_id, s.name AS set_name, r.identifier, r.platform, r.title, r.content,
                r.context, r.created_at, r.updated_at, l.type,
                CASE WHEN l.from_id = ?1 THEN 'to' ELSE 'from' END AS direction
         FROM record_links l
         JOIN records r ON r.id = CASE WHEN l.from_id = ?1 THEN l.to_id ELSE l.from_id END
         JOIN sets s ON s.id = r.set_id
         WHERE l.from_id = ?1 OR l.to_id = ?1
         ORDER BY s.name COLLATE NOCASE, r.identifier COLLATE NOCASE",
    )?;
    let rows = statement.query_map([row.id], |row| {
        Ok((
            record_row_mapper(row)?,
            row.get::<_, String>(10)?,
            row.get::<_, String>(11)?,
        ))
    })?;
    let mut links = Vec::new();
    for link in rows {
        let (neighbor, link_type, direction) = link?;
        links.push(RecordLink {
            link_type,
            direction,
            record: record_from_row(db, &neighbor)?,
        });
    }
    Ok(RecordDetail {
        record: base,
        links,
        todos: Vec::new(),
    })
}

pub fn get_record(
    data_dir: &Path,
    reference: &str,
    with_links: bool,
) -> Result<Option<RecordDetail>, RecordError> {
    let db = open_db(data_dir)?;
    match find_record_row(&db, reference)? {
        Some(row) => Ok(Some(detail_from_row(&db, &row, with_links)?)),
        None => Ok(None),
    }
}

pub fn resolve_todo_record_refs(
    data_dir: &Path,
    refs: &[String],
) -> Result<HashMap<String, String>, RecordError> {
    let mut entries: Vec<(String, String)> = Vec::new();
    let mut seen = HashSet::new();
    for reference in refs {
        if !seen.insert(reference.clone()) {
            continue;
        }
        let identifier = parse_record_ref(reference)
            .map(|(_, identifier)| identifier)
            .unwrap_or_default();
        entries.push((reference.clone(), identifier));
    }
    let db = open_db(data_dir)?;
    resolve_todo_refs_map(&db, &entries)
}

pub fn link_records(
    data_dir: &Path,
    from: &str,
    to: &str,
    link_type: &str,
) -> Result<(), RecordError> {
    let db = open_db(data_dir)?;
    let source = find_record_row(&db, from)?
        .ok_or_else(|| RecordError::msg(format!("record not found: {from}")))?;
    let target = find_record_row(&db, to)?
        .ok_or_else(|| RecordError::msg(format!("record not found: {to}")))?;
    if source.id == target.id {
        return Err(RecordError::msg("a record cannot link to itself"));
    }
    let label = link_type.trim();
    if label.is_empty() {
        return Err(RecordError::msg("a link needs a type"));
    }
    if label.contains('/') {
        return Err(RecordError::msg("a link type cannot contain \"/\""));
    }
    if label.chars().count() > 60 {
        return Err(RecordError::msg("link type is too long"));
    }
    db.execute(
        "INSERT OR IGNORE INTO record_links(from_id, to_id, type, created_at) VALUES(?1, ?2, ?3, ?4)",
        params![source.id, target.id, label, now_iso()],
    )?;
    Ok(())
}

pub fn unlink_records(
    data_dir: &Path,
    from: &str,
    to: &str,
    link_type: &str,
) -> Result<bool, RecordError> {
    let db = open_db(data_dir)?;
    let Some(source) = find_record_row(&db, from)? else {
        return Ok(false);
    };
    let Some(target) = find_record_row(&db, to)? else {
        return Ok(false);
    };
    let changed = db.execute(
        "DELETE FROM record_links WHERE from_id = ?1 AND to_id = ?2 AND type = ?3 COLLATE NOCASE",
        params![source.id, target.id, link_type.trim()],
    )?;
    Ok(changed != 0)
}
