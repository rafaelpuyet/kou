use std::path::Path;

use rusqlite::types::Value;
use rusqlite::{Connection, params_from_iter};

use crate::record::RecordError;
use crate::record::db::{RecordSummary, SearchRecordsInput, record_ref, record_tags};
use crate::storage::open_db;

fn like_pattern(query: &str) -> String {
    let mut escaped = String::new();
    for ch in query.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            escaped.push('\\');
        }
        escaped.push(ch);
    }
    format!("%{escaped}%")
}

pub fn search_records(
    data_dir: &Path,
    input: &SearchRecordsInput,
) -> Result<(i64, Vec<RecordSummary>), RecordError> {
    let db = open_db(data_dir)?;
    search_in(&db, input)
}

fn search_in(
    db: &Connection,
    input: &SearchRecordsInput,
) -> Result<(i64, Vec<RecordSummary>), RecordError> {
    let mut clauses: Vec<&str> = Vec::new();
    let mut values: Vec<Value> = Vec::new();
    if let Some(set) = input
        .set
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        clauses.push("s.name = ? COLLATE NOCASE");
        values.push(Value::Text(set.to_owned()));
    }
    if let Some(tag) = input
        .tag
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        clauses.push(
            "EXISTS (SELECT 1 FROM record_tags rt WHERE rt.record_id = r.id AND rt.tag = ? COLLATE NOCASE)",
        );
        values.push(Value::Text(tag.to_owned()));
    }
    if let Some(query) = input.q.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
        clauses.push(
            "(r.title LIKE ? ESCAPE '\\' OR r.content LIKE ? ESCAPE '\\' OR r.context LIKE ? ESCAPE '\\' OR r.identifier LIKE ? ESCAPE '\\')",
        );
        let pattern = like_pattern(query);
        for _ in 0..4 {
            values.push(Value::Text(pattern.clone()));
        }
    }
    let where_clause = if clauses.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", clauses.join(" AND "))
    };
    let limit = input.limit.unwrap_or(20).clamp(1, 50);
    let offset = input.offset.unwrap_or(0).max(0);

    let count_sql =
        format!("SELECT COUNT(*) FROM records r JOIN sets s ON s.id = r.set_id {where_clause}");
    let total: i64 = db.query_row(&count_sql, params_from_iter(values.iter()), |row| {
        row.get(0)
    })?;

    let rows_sql = format!(
        "SELECT r.id, s.name AS set_name, r.identifier, r.title, r.updated_at
         FROM records r JOIN sets s ON s.id = r.set_id
         {where_clause}
         ORDER BY r.updated_at DESC, r.id DESC
         LIMIT ? OFFSET ?"
    );
    let mut all_values = values;
    all_values.push(Value::Integer(limit));
    all_values.push(Value::Integer(offset));
    let mut statement = db.prepare(&rows_sql)?;
    let rows = statement.query_map(params_from_iter(all_values.iter()), |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
        ))
    })?;
    let mut records = Vec::new();
    for row in rows {
        let (id, set, identifier, title, updated_at) = row?;
        records.push(RecordSummary {
            record_ref: record_ref(&set, &identifier),
            set,
            title,
            tags: record_tags(db, id)?,
            updated_at,
        });
    }
    Ok((total, records))
}
