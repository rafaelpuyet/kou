// Vector and FTS5 keyword queries over the derived index.
use std::collections::HashSet;

use rusqlite::{Connection, params};

use crate::memory::MemoryError;
use crate::memory::search::index_store::ChunkHit;

fn cosine(a: &[f32], b: &[f32]) -> f64 {
    let n = a.len().min(b.len());
    let mut dot = 0.0f64;
    let mut na = 0.0f64;
    let mut nb = 0.0f64;
    for index in 0..n {
        let x = f64::from(a[index]);
        let y = f64::from(b[index]);
        dot += x * y;
        na += x * x;
        nb += y * y;
    }
    if na == 0.0 || nb == 0.0 {
        return 0.0;
    }
    dot / (na.sqrt() * nb.sqrt())
}

fn blob_to_embedding(blob: &[u8]) -> Vec<f32> {
    blob.chunks_exact(4)
        .map(|chunk| f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
        .collect()
}

/// Cosine over every embedding, best-first; vectors from another dimension are skipped and
/// marked stale so the next pass re-embeds them.
pub fn search_vector(
    db: &Connection,
    query: &[f32],
    limit: usize,
) -> Result<Vec<ChunkHit>, MemoryError> {
    let mut statement =
        db.prepare("SELECT id, vector FROM chunks WHERE vector IS NOT NULL ORDER BY rowid DESC")?;
    let rows = statement.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, Vec<u8>>(1)?))
    })?;
    let mut scored = Vec::new();
    let mut mismatched = Vec::new();
    for row in rows {
        let (id, blob) = row?;
        let vector = blob_to_embedding(&blob);
        if vector.len() != query.len() {
            mismatched.push(id);
            continue;
        }
        scored.push(ChunkHit {
            id,
            score: cosine(query, &vector),
        });
    }
    for id in &mismatched {
        db.execute("UPDATE chunks SET vector = NULL WHERE id = ?1", [id])?;
    }
    scored.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    scored.truncate(limit);
    Ok(scored)
}

fn group_thousands(digits: &str) -> String {
    let mut out = String::new();
    let length = digits.len();
    for (index, c) in digits.chars().enumerate() {
        if index > 0 && (length - index).is_multiple_of(3) {
            out.push('.');
        }
        out.push(c);
    }
    out
}

/// Grouped variants too, so a query "4000" also matches a document written "4.000".
fn expand_term(term: &str) -> Vec<String> {
    let digits_part = term.strip_prefix('$').unwrap_or(term);
    let valid = !digits_part.is_empty()
        && digits_part
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_digit())
        && digits_part
            .chars()
            .all(|c| c.is_ascii_digit() || c == '.' || c == ',');
    if !valid {
        return vec![term.to_owned()];
    }
    let digits: String = term.chars().filter(|c| c.is_ascii_digit()).collect();
    if digits.len() < 4 {
        return vec![term.to_owned()];
    }
    vec![term.to_owned(), digits.clone(), group_thousands(&digits)]
}

pub fn fts_search(db: &Connection, query: &str, limit: usize) -> Vec<ChunkHit> {
    let terms: Vec<String> = query
        .split_whitespace()
        .map(|term| term.replace('"', "").trim().to_owned())
        .filter(|term| !term.is_empty())
        .collect();
    if terms.is_empty() {
        return Vec::new();
    }
    let mut expanded = Vec::new();
    let mut seen = HashSet::new();
    for term in &terms {
        for variant in expand_term(term) {
            if seen.insert(variant.clone()) {
                expanded.push(variant);
            }
        }
    }
    let match_query = expanded
        .iter()
        .map(|term| format!("\"{term}\""))
        .collect::<Vec<_>>()
        .join(" OR ");
    let run = || -> rusqlite::Result<Vec<ChunkHit>> {
        let mut statement = db.prepare(
            "SELECT chunk_id AS id, bm25(chunks_fts) AS score FROM chunks_fts WHERE chunks_fts MATCH ?1 ORDER BY score LIMIT ?2",
        )?;
        let rows = statement.query_map(params![match_query, limit as i64], |row| {
            Ok(ChunkHit {
                id: row.get(0)?,
                score: row.get(1)?,
            })
        })?;
        let mut hits = Vec::new();
        for row in rows {
            hits.push(row?);
        }
        Ok(hits)
    };
    run().unwrap_or_default()
}
