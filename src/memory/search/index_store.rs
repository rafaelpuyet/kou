// Derived SQLite index for memory markdown: files (hash), chunks (vector + text) and an
// FTS5 table for the keyword lane, incremental by file hash. Disposable: it rebuilds.
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::{Connection, OptionalExtension, params};

use crate::memory::MemoryError;
use crate::memory::path_util::{relative_key, resolve_from};
use crate::memory::search::chunker::{SECTION_MAX_CHARS, chunk_id, chunk_text, split_sections};
use crate::memory::search::embedder::Embedder;
use crate::memory::search::paths::is_excluded_dir;

#[derive(Debug, Clone, PartialEq)]
pub struct ChunkHit {
    pub id: String,
    pub score: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IndexResult {
    pub indexed: usize,
    pub skipped: usize,
    pub deleted: usize,
    pub chunks: usize,
}

/// One directory contributing `.md` files. `base` is what the stored relative path is computed
/// from (defaults to `dir`).
#[derive(Debug, Clone)]
pub struct MemoryRoot {
    pub dir: PathBuf,
    pub base: Option<PathBuf>,
    pub skip_dirs: Vec<String>,
    /// Index these under `dir` instead of scanning it: the base notes share a folder with SOUL.md.
    pub files: Vec<String>,
}

impl MemoryRoot {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        MemoryRoot {
            dir: dir.into(),
            base: None,
            skip_dirs: Vec::new(),
            files: Vec::new(),
        }
    }
}

pub fn embedding_to_blob(vector: &[f32]) -> Vec<u8> {
    vector
        .iter()
        .flat_map(|value| value.to_le_bytes())
        .collect()
}

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, hash TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS chunks (
  id TEXT PRIMARY KEY,
  relative_path TEXT NOT NULL,
  heading TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  body TEXT NOT NULL,
  vector BLOB,
  file_hash TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chunks_path ON chunks(relative_path);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  chunk_id UNINDEXED,
  text,
  tokenize='unicode61 remove_diacritics 1'
);
"#;

pub fn open_index(db_path: &Path) -> Result<Connection, MemoryError> {
    if let Some(parent) = db_path.parent() {
        fs::create_dir_all(parent)?;
    }
    let db = Connection::open(db_path)?;
    db.execute_batch("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;")?;
    db.execute_batch(SCHEMA)?;
    Ok(db)
}

fn read_index_meta(db: &Connection, key: &str) -> Result<String, MemoryError> {
    let value: Option<String> = db
        .query_row(
            "SELECT value FROM index_meta WHERE key = ?1",
            [key],
            |row| row.get(0),
        )
        .optional()?;
    Ok(value.unwrap_or_default())
}

fn write_index_meta(db: &Connection, key: &str, value: &str) -> Result<(), MemoryError> {
    db.execute(
        "INSERT INTO index_meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )?;
    Ok(())
}

fn list_memory_files(root: &Path, skip_dirs: &HashSet<String>) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut pending = vec![root.to_path_buf()];
    while let Some(current) = pending.pop() {
        let Ok(entries) = fs::read_dir(&current) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if is_excluded_dir(&name) {
                continue;
            }
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if file_type.is_dir() {
                if skip_dirs.contains(&name) {
                    continue;
                }
                pending.push(entry.path());
            } else if file_type.is_file() && name.ends_with(".md") {
                found.push(entry.path());
            }
        }
    }
    found.sort();
    found
}

struct FileEntry {
    key: String,
    hash: String,
    text: String,
}

fn read_entries(roots: &[MemoryRoot]) -> Vec<FileEntry> {
    let mut out = Vec::new();
    for root in roots {
        let paths: Vec<PathBuf> = if root.files.is_empty() {
            let skip: HashSet<String> = root.skip_dirs.iter().cloned().collect();
            list_memory_files(&root.dir, &skip)
        } else {
            root.files.iter().map(|name| root.dir.join(name)).collect()
        };
        let base = root.base.clone().unwrap_or_else(|| root.dir.clone());
        for abs_path in paths {
            let Ok(text) =
                fs::read(&abs_path).map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
            else {
                continue;
            };
            out.push(FileEntry {
                key: relative_key(&base, &abs_path),
                hash: crate::memory::sha256_hex(&text),
                text,
            });
        }
    }
    out
}

struct NewChunk {
    heading: String,
    text: String,
    body: String,
    vector: Option<Vec<f32>>,
}

fn chunk_ids(db: &Connection, key: &str) -> Result<Vec<String>, MemoryError> {
    let mut statement = db.prepare("SELECT id FROM chunks WHERE relative_path = ?1")?;
    let rows = statement.query_map([key], |row| row.get::<_, String>(0))?;
    let mut ids = Vec::new();
    for row in rows {
        ids.push(row?);
    }
    Ok(ids)
}

fn remove_file(db: &Connection, key: &str) -> Result<(), MemoryError> {
    let ids = chunk_ids(db, key)?;
    let transaction = db.unchecked_transaction()?;
    for id in &ids {
        transaction.execute("DELETE FROM chunks_fts WHERE chunk_id = ?1", [id])?;
    }
    transaction.execute("DELETE FROM chunks WHERE relative_path = ?1", [key])?;
    transaction.execute("DELETE FROM files WHERE path = ?1", [key])?;
    transaction.commit()?;
    Ok(())
}

fn replace_file(
    db: &Connection,
    key: &str,
    hash: &str,
    chunks: &[NewChunk],
) -> Result<(), MemoryError> {
    let ids = chunk_ids(db, key)?;
    let transaction = db.unchecked_transaction()?;
    for id in &ids {
        transaction.execute("DELETE FROM chunks_fts WHERE chunk_id = ?1", [id])?;
    }
    transaction.execute("DELETE FROM chunks WHERE relative_path = ?1", [key])?;
    transaction.execute(
        "INSERT OR REPLACE INTO files (path, hash) VALUES (?1, ?2)",
        params![key, hash],
    )?;
    for (index, chunk) in chunks.iter().enumerate() {
        let id = chunk_id(key, &chunk.heading, index);
        let vector = chunk.vector.as_deref().map(embedding_to_blob);
        transaction.execute(
            "INSERT INTO chunks (id, relative_path, heading, text, body, vector, file_hash) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![id, key, chunk.heading, chunk.text, chunk.body, vector, hash],
        )?;
        transaction.execute(
            "INSERT INTO chunks_fts (chunk_id, text) VALUES (?1, ?2)",
            params![id, chunk.text],
        )?;
    }
    transaction.commit()?;
    Ok(())
}

fn has_missing_vectors(db: &Connection, key: &str) -> Result<bool, MemoryError> {
    let count: i64 = db.query_row(
        "SELECT COUNT(*) FROM chunks WHERE relative_path = ?1 AND vector IS NULL",
        [key],
        |row| row.get(0),
    )?;
    Ok(count > 0)
}

fn normalize_roots(roots: &[MemoryRoot]) -> Vec<MemoryRoot> {
    roots
        .iter()
        .map(|root| MemoryRoot {
            dir: resolve_from(&root.dir, Path::new(".")),
            base: root
                .base
                .as_ref()
                .map(|base| resolve_from(base, Path::new("."))),
            skip_dirs: root.skip_dirs.clone(),
            files: root.files.clone(),
        })
        .collect()
}

/// A single string is a root whose stored paths are relative to itself.
pub fn index_memory(
    roots: &[MemoryRoot],
    db_path: &Path,
    embedder: Option<&dyn Embedder>,
) -> Result<IndexResult, MemoryError> {
    let db = open_index(db_path)?;
    let identity = embedder.map(|value| value.identity()).unwrap_or("");
    let previous = read_index_meta(&db, "embedder")?;
    let previous_dim = read_index_meta(&db, "embedder_dim")?
        .parse::<usize>()
        .unwrap_or(0);
    let dim = embedder.map(|value| value.dim()).unwrap_or(0);
    let dimension_changed = previous_dim > 0 && dim > 0 && previous_dim != dim;
    if !identity.is_empty() && (previous != identity || dimension_changed) {
        let before: i64 = db.query_row(
            "SELECT COUNT(*) FROM chunks WHERE vector IS NOT NULL",
            [],
            |row| row.get(0),
        )?;
        if before > 0 {
            db.execute("UPDATE chunks SET vector = NULL", [])?;
        }
        write_index_meta(&db, "embedder", identity)?;
    }
    let files = read_entries(&normalize_roots(roots));
    let mut known = HashMap::new();
    {
        let mut statement = db.prepare("SELECT path, hash FROM files")?;
        let rows = statement.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (path, hash) = row?;
            known.insert(path, hash);
        }
    }
    let current: HashSet<String> = files.iter().map(|file| file.key.clone()).collect();
    let mut deleted = 0usize;
    for key in known.keys() {
        if !current.contains(key) {
            remove_file(&db, key)?;
            deleted += 1;
        }
    }

    let mut indexed = 0usize;
    let mut skipped = 0usize;
    let cooling = embedder.is_some_and(|value| value.cooling_down());
    for file in files {
        let unchanged = known.get(&file.key).is_some_and(|hash| *hash == file.hash);
        if unchanged {
            let missing = embedder.is_some() && !cooling && has_missing_vectors(&db, &file.key)?;
            if !missing {
                skipped += 1;
                continue;
            }
        }
        let sections = split_sections(&file.text, SECTION_MAX_CHARS);
        let texts: Vec<String> = sections
            .iter()
            .map(|section| chunk_text(&file.key, section))
            .collect();
        let vectors = match embedder {
            Some(embedder) if !texts.is_empty() => embedder.embed(&texts)?,
            _ => Vec::new(),
        };
        let chunks: Vec<NewChunk> = sections
            .iter()
            .enumerate()
            .map(|(index, section)| NewChunk {
                heading: section.heading.clone(),
                text: texts[index].clone(),
                body: section.body.clone(),
                vector: vectors.get(index).cloned(),
            })
            .collect();
        replace_file(&db, &file.key, &file.hash, &chunks)?;
        indexed += 1;
    }

    let final_dim = embedder.map(|value| value.dim()).unwrap_or(0);
    if !identity.is_empty() && final_dim > 0 {
        write_index_meta(&db, "embedder_dim", &final_dim.to_string())?;
    }
    let chunks: i64 = db.query_row("SELECT COUNT(*) FROM chunks", [], |row| row.get(0))?;
    Ok(IndexResult {
        indexed,
        skipped,
        deleted,
        chunks: chunks as usize,
    })
}
