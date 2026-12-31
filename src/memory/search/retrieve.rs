// Hybrid memory retrieval: keyword (FTS5) + semantic (vector) lanes fused with Reciprocal
// Rank Fusion, a double-hit bonus when both agree, plus an optional regex lane. Returns paths
// + highlights, never full documents.
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

use regex::RegexBuilder;
use rusqlite::{Connection, OptionalExtension};

use crate::memory::MemoryError;
use crate::memory::search::embedder::Embedder;
use crate::memory::search::index_query::{fts_search, search_vector};
use crate::memory::search::index_store::{ChunkHit, MemoryRoot, index_memory, open_index};
use crate::memory::search::paths::SearchPaths;
use crate::memory::search::reranker::Reranker;

const RRF_K: f64 = 60.0;
const DOUBLE_HIT_BONUS: f64 = 0.02;

#[derive(Debug, Clone, PartialEq)]
pub struct MemorySearchHit {
    pub path: String,
    pub heading: String,
    pub text: String,
    pub body: String,
    pub score: f64,
    pub via: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct SearchQuery {
    pub semantic: Vec<String>,
    pub keyword: Vec<String>,
    pub regex: Option<String>,
    pub ignore_case: Option<bool>,
    pub top_k: Option<usize>,
    pub candidate_k: Option<usize>,
}

impl SearchQuery {
    pub fn keyword(term: impl Into<String>) -> Self {
        SearchQuery {
            keyword: vec![term.into()],
            ..SearchQuery::default()
        }
    }

    pub fn semantic(term: impl Into<String>) -> Self {
        SearchQuery {
            semantic: vec![term.into()],
            ..SearchQuery::default()
        }
    }
}

struct PatternHit {
    id: String,
    excerpt: String,
}

fn regex_hits(
    db: &Connection,
    pattern: &str,
    ignore_case: bool,
    limit: usize,
) -> Result<Vec<PatternHit>, MemoryError> {
    let regex = RegexBuilder::new(pattern)
        .case_insensitive(ignore_case)
        .multi_line(true)
        .build()
        .map_err(|error| MemoryError::invalid(format!("invalid regex: {error}")))?;
    let mut statement = db.prepare("SELECT id, text FROM chunks ORDER BY rowid")?;
    let rows = statement.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut hits = Vec::new();
    for row in rows {
        let (id, text) = row?;
        let Some(found) = regex.find(&text) else {
            continue;
        };
        let chars: Vec<char> = text.chars().collect();
        let match_char = text[..found.start()].chars().count();
        let start = match_char.saturating_sub(100);
        let end = (start + 400).min(chars.len());
        let excerpt: String = chars[start..end].iter().collect();
        hits.push(PatternHit { id, excerpt });
        if hits.len() >= limit {
            break;
        }
    }
    Ok(hits)
}

struct Lane {
    kind: &'static str,
    hits: Vec<ChunkHit>,
}

#[derive(Clone)]
struct Fused {
    hit: ChunkHit,
    via: Vec<String>,
}

struct ChunkRow {
    path: String,
    heading: String,
    text: String,
    body: String,
}

fn chunk_rows(db: &Connection, ids: &[String]) -> Result<HashMap<String, ChunkRow>, MemoryError> {
    let mut statement =
        db.prepare("SELECT relative_path, heading, text, body FROM chunks WHERE id = ?1")?;
    let mut out = HashMap::new();
    for id in ids {
        let row = statement
            .query_row([id], |row| {
                Ok(ChunkRow {
                    path: row.get(0)?,
                    heading: row.get(1)?,
                    text: row.get(2)?,
                    body: row.get(3)?,
                })
            })
            .optional()?;
        if let Some(row) = row {
            out.insert(id.clone(), row);
        }
    }
    Ok(out)
}

fn hybrid_search(
    db: &Connection,
    semantic: &[String],
    keyword: &[String],
    patterns: &[PatternHit],
    embedder: Option<&dyn Embedder>,
    candidate_k: usize,
) -> Result<Vec<Fused>, MemoryError> {
    let mut lanes = Vec::new();
    if !patterns.is_empty() {
        lanes.push(Lane {
            kind: "regex",
            hits: patterns
                .iter()
                .map(|hit| ChunkHit {
                    id: hit.id.clone(),
                    score: 1.0,
                })
                .collect(),
        });
    }
    for term in keyword {
        let trimmed = term.trim();
        if !trimmed.is_empty() {
            lanes.push(Lane {
                kind: "keyword",
                hits: fts_search(db, trimmed, candidate_k),
            });
        }
    }
    if let Some(embedder) = embedder {
        let terms: Vec<String> = semantic
            .iter()
            .map(|term| term.trim().to_owned())
            .filter(|term| !term.is_empty())
            .collect();
        if !terms.is_empty() {
            let vectors = embedder.embed(&terms)?;
            for vector in vectors {
                lanes.push(Lane {
                    kind: "semantic",
                    hits: search_vector(db, &vector, candidate_k)?,
                });
            }
        }
    }

    let mut ids: Vec<String> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    let mut scores: Vec<f64> = Vec::new();
    let mut kinds: Vec<Vec<&'static str>> = Vec::new();
    for lane in &lanes {
        for (position, hit) in lane.hits.iter().enumerate() {
            let slot = match index.get(&hit.id) {
                Some(slot) => *slot,
                None => {
                    let slot = ids.len();
                    index.insert(hit.id.clone(), slot);
                    ids.push(hit.id.clone());
                    scores.push(0.0);
                    kinds.push(Vec::new());
                    slot
                }
            };
            scores[slot] += 1.0 / (RRF_K + position as f64 + 1.0);
            if !kinds[slot].contains(&lane.kind) {
                kinds[slot].push(lane.kind);
            }
        }
    }
    let mut fused: Vec<Fused> = (0..ids.len())
        .map(|slot| {
            let bonus = if kinds[slot].contains(&"keyword") && kinds[slot].contains(&"semantic") {
                DOUBLE_HIT_BONUS
            } else {
                0.0
            };
            Fused {
                hit: ChunkHit {
                    id: ids[slot].clone(),
                    score: scores[slot] + bonus,
                },
                via: kinds[slot].iter().map(|kind| (*kind).to_owned()).collect(),
            }
        })
        .collect();
    fused.sort_by(|a, b| {
        b.hit
            .score
            .partial_cmp(&a.hit.score)
            .unwrap_or(Ordering::Equal)
    });
    Ok(fused)
}

pub fn search_markdown(
    roots: &[MemoryRoot],
    db_path: &std::path::Path,
    embedder: Option<&dyn Embedder>,
    query: &SearchQuery,
) -> Result<Vec<MemorySearchHit>, MemoryError> {
    search_markdown_with_reranker(roots, db_path, embedder, None, query)
}

pub fn search_markdown_with_reranker(
    roots: &[MemoryRoot],
    db_path: &std::path::Path,
    embedder: Option<&dyn Embedder>,
    reranker: Option<&dyn Reranker>,
    query: &SearchQuery,
) -> Result<Vec<MemorySearchHit>, MemoryError> {
    let top_k = query.top_k.unwrap_or(10);
    let candidate_k = query.candidate_k.unwrap_or(20);
    let regex_pattern = query.regex.as_deref().filter(|pattern| !pattern.is_empty());
    let pattern_only =
        regex_pattern.is_some() && query.keyword.is_empty() && query.semantic.is_empty();
    index_memory(roots, db_path, if pattern_only { None } else { embedder })?;
    let db = open_index(db_path)?;
    let patterns = match regex_pattern {
        Some(pattern) => regex_hits(
            &db,
            pattern,
            query.ignore_case.unwrap_or(true),
            query.candidate_k.unwrap_or(top_k),
        )?,
        None => Vec::new(),
    };
    let excerpts: HashMap<String, String> = patterns
        .iter()
        .map(|hit| (hit.id.clone(), hit.excerpt.clone()))
        .collect();
    let fused = hybrid_search(
        &db,
        &query.semantic,
        &query.keyword,
        &patterns,
        embedder,
        candidate_k,
    )?;
    if fused.is_empty() {
        return Ok(Vec::new());
    }
    let ids: Vec<String> = fused.iter().map(|item| item.hit.id.clone()).collect();
    let rows = chunk_rows(&db, &ids)?;
    let mut ordered = fused;
    if let Some(reranker) = reranker
        && !pattern_only
    {
        let pool_len = candidate_k.min(ordered.len());
        if pool_len > 0 {
            let docs: Vec<String> = ordered[..pool_len]
                .iter()
                .map(|item| {
                    rows.get(&item.hit.id)
                        .map(|row| row.text.clone())
                        .unwrap_or_default()
                })
                .collect();
            let semantic = query.semantic.join(" ");
            let joined = if semantic.is_empty() {
                query.keyword.join(" ")
            } else {
                semantic
            };
            if let Ok(ranked) = reranker.rerank(joined.trim(), &docs, Some(top_k))
                && !ranked.is_empty()
            {
                let mut seen = HashSet::new();
                let mut head = Vec::new();
                for item in ranked {
                    if item.index >= pool_len || !seen.insert(item.index) {
                        continue;
                    }
                    let source = &ordered[item.index];
                    head.push(Fused {
                        hit: ChunkHit {
                            id: source.hit.id.clone(),
                            score: f64::from(item.score),
                        },
                        via: source.via.clone(),
                    });
                }
                let rest: Vec<Fused> = (0..pool_len)
                    .filter(|index| !seen.contains(index))
                    .map(|index| ordered[index].clone())
                    .collect();
                let tail: Vec<Fused> = ordered[pool_len..].to_vec();
                head.extend(rest);
                head.extend(tail);
                ordered = head;
            }
        }
    }
    Ok(ordered
        .into_iter()
        .take(top_k)
        .map(|item| {
            let row = rows.get(&item.hit.id);
            let path = row.map(|value| value.path.clone()).unwrap_or_default();
            let heading = row.map(|value| value.heading.clone()).unwrap_or_default();
            let (text, body) = match excerpts.get(&item.hit.id) {
                Some(excerpt) => (excerpt.clone(), excerpt.clone()),
                None => (
                    row.map(|value| value.text.clone()).unwrap_or_default(),
                    row.map(|value| value.body.clone()).unwrap_or_default(),
                ),
            };
            MemorySearchHit {
                path,
                heading,
                text,
                body,
                score: item.hit.score,
                via: item.via,
            }
        })
        .collect())
}

fn search_roots(paths: &SearchPaths) -> Vec<MemoryRoot> {
    let mut memory_root = MemoryRoot::new(paths.memory_root.clone());
    memory_root.base = Some(paths.memory_root.clone());
    memory_root.skip_dirs = vec!["journal".to_owned()];
    let mut journal_root = MemoryRoot::new(paths.journal_root.clone());
    journal_root.base = Some(paths.memory_root.clone());
    let mut profile_root = MemoryRoot::new(paths.profile_root.clone());
    profile_root.base = Some(paths.profile_base.clone());
    profile_root.files = vec!["MEMORY.md".to_owned(), "USER.md".to_owned()];
    vec![memory_root, journal_root, profile_root]
}

pub fn search_memory(
    paths: &SearchPaths,
    embedder: Option<&dyn Embedder>,
    query: &SearchQuery,
) -> Result<Vec<MemorySearchHit>, MemoryError> {
    search_memory_with_reranker(paths, embedder, None, query)
}

pub fn search_memory_with_reranker(
    paths: &SearchPaths,
    embedder: Option<&dyn Embedder>,
    reranker: Option<&dyn Reranker>,
    query: &SearchQuery,
) -> Result<Vec<MemorySearchHit>, MemoryError> {
    search_markdown_with_reranker(
        &search_roots(paths),
        &paths.db_path,
        embedder,
        reranker,
        query,
    )
}
