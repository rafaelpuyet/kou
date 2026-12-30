use std::cmp::Ordering;
use std::collections::BTreeMap;

use regex::RegexBuilder;

use crate::manual::ManualError;
use crate::manual::search::SearchInput;
use crate::manual::store::ManualDoc;
use crate::memory::search::chunker::SECTION_MAX_CHARS;
use crate::memory::{Embedder, chunk_text, split_sections};

const RRF_K: f64 = 60.0;
const DOUBLE_HIT_BONUS: f64 = 0.02;

pub(crate) struct RankedHit {
    pub doc_index: usize,
    pub body: String,
    pub via: Vec<&'static str>,
}

struct Chunk {
    doc_index: usize,
    text: String,
    body: String,
}

struct Lane {
    kind: &'static str,
    hits: Vec<(usize, String)>,
}

struct Fused {
    doc_index: usize,
    score: f64,
    via: Vec<&'static str>,
    body: String,
}

fn search_text(doc: &ManualDoc) -> String {
    format!(
        "# {}\n\n{}\n\n{}\n\n{}",
        doc.route,
        doc.id,
        doc.covers.as_deref().unwrap_or(""),
        doc.body
    )
}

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

fn tokenize(text: &str) -> Vec<String> {
    text.to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|token| !token.is_empty())
        .map(str::to_owned)
        .collect()
}

fn keyword_lane(
    docs: &[ManualDoc],
    chunks: &[Chunk],
    term: &str,
    candidate_k: usize,
) -> Vec<(usize, String)> {
    let subterms: Vec<Vec<String>> = term
        .split_whitespace()
        .map(tokenize)
        .filter(|tokens| !tokens.is_empty())
        .collect();
    if subterms.is_empty() {
        return Vec::new();
    }
    let mut best: Vec<Option<(f64, String)>> = vec![None; docs.len()];
    for chunk in chunks {
        let lowered = chunk.text.to_lowercase();
        let mut score = 0.0f64;
        for tokens in &subterms {
            let all_present = tokens.iter().all(|token| lowered.contains(token.as_str()));
            if all_present {
                for token in tokens {
                    score += lowered.matches(token.as_str()).count() as f64;
                }
            }
        }
        if score > 0.0 {
            let slot = &mut best[chunk.doc_index];
            if slot.as_ref().is_none_or(|(current, _)| score > *current) {
                *slot = Some((score, chunk.body.clone()));
            }
        }
    }
    let mut scored: Vec<(usize, f64, String)> = best
        .into_iter()
        .enumerate()
        .filter_map(|(doc_index, value)| value.map(|(score, body)| (doc_index, score, body)))
        .collect();
    scored.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(Ordering::Equal));
    scored
        .into_iter()
        .take(candidate_k)
        .map(|(doc_index, _, body)| (doc_index, body))
        .collect()
}

fn regex_lane(
    docs: &[ManualDoc],
    chunks: &[Chunk],
    pattern: &str,
    ignore_case: bool,
    candidate_k: usize,
) -> Result<Vec<(usize, String)>, ManualError> {
    let regex = RegexBuilder::new(pattern)
        .case_insensitive(ignore_case)
        .multi_line(true)
        .build()
        .map_err(|error| ManualError::msg(format!("invalid regex: {error}")))?;
    let mut seen = vec![false; docs.len()];
    let mut hits = Vec::new();
    for chunk in chunks {
        if seen[chunk.doc_index] {
            continue;
        }
        if regex.is_match(&chunk.text) {
            seen[chunk.doc_index] = true;
            hits.push((chunk.doc_index, chunk.body.clone()));
            if hits.len() >= candidate_k {
                break;
            }
        }
    }
    Ok(hits)
}

fn semantic_lane(
    docs: &[ManualDoc],
    chunks: &[Chunk],
    vectors: &[Vec<f32>],
    query: &[f32],
    candidate_k: usize,
) -> Vec<(usize, String)> {
    let mut best: Vec<Option<(f64, String)>> = vec![None; docs.len()];
    for (index, chunk) in chunks.iter().enumerate() {
        let Some(vector) = vectors.get(index) else {
            continue;
        };
        let score = cosine(query, vector);
        let slot = &mut best[chunk.doc_index];
        if slot.as_ref().is_none_or(|(current, _)| score > *current) {
            *slot = Some((score, chunk.body.clone()));
        }
    }
    let mut scored: Vec<(usize, f64, String)> = best
        .into_iter()
        .enumerate()
        .filter_map(|(doc_index, value)| value.map(|(score, body)| (doc_index, score, body)))
        .collect();
    scored.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(Ordering::Equal));
    scored
        .into_iter()
        .take(candidate_k)
        .map(|(doc_index, _, body)| (doc_index, body))
        .collect()
}

pub(crate) fn hybrid_search(
    docs: &[ManualDoc],
    embedder: Option<&dyn Embedder>,
    input: &SearchInput,
    candidate_k: usize,
) -> Result<Vec<RankedHit>, ManualError> {
    let mut chunks: Vec<Chunk> = Vec::new();
    for (doc_index, doc) in docs.iter().enumerate() {
        let text = search_text(doc);
        let sections = split_sections(&text, SECTION_MAX_CHARS);
        for section in &sections {
            chunks.push(Chunk {
                doc_index,
                text: chunk_text(&doc.file, section),
                body: section.body.clone(),
            });
        }
    }
    let mut lanes: Vec<Lane> = Vec::new();
    if let Some(pattern) = input.regex.as_deref().filter(|value| !value.is_empty()) {
        lanes.push(Lane {
            kind: "regex",
            hits: regex_lane(
                docs,
                &chunks,
                pattern,
                input.ignore_case.unwrap_or(true),
                candidate_k,
            )?,
        });
    }
    for term in &input.keyword {
        if term.trim().is_empty() {
            continue;
        }
        lanes.push(Lane {
            kind: "keyword",
            hits: keyword_lane(docs, &chunks, term.trim(), candidate_k),
        });
    }
    if let Some(embedder) = embedder {
        let terms: Vec<String> = input
            .semantic
            .iter()
            .map(|term| term.trim().to_owned())
            .filter(|term| !term.is_empty())
            .collect();
        if !terms.is_empty() {
            let query_vectors = embedder.embed(&terms)?;
            let texts: Vec<String> = chunks.iter().map(|chunk| chunk.text.clone()).collect();
            let chunk_vectors = if texts.is_empty() {
                Vec::new()
            } else {
                embedder.embed(&texts)?
            };
            for query in query_vectors.iter().take(terms.len()) {
                lanes.push(Lane {
                    kind: "semantic",
                    hits: semantic_lane(docs, &chunks, &chunk_vectors, query, candidate_k),
                });
            }
        }
    }
    let mut index: BTreeMap<usize, usize> = BTreeMap::new();
    let mut fused: Vec<Fused> = Vec::new();
    for lane in &lanes {
        for (position, (doc_index, body)) in lane.hits.iter().enumerate() {
            let slot = match index.get(doc_index) {
                Some(slot) => *slot,
                None => {
                    let slot = fused.len();
                    index.insert(*doc_index, slot);
                    fused.push(Fused {
                        doc_index: *doc_index,
                        score: 0.0,
                        via: Vec::new(),
                        body: body.clone(),
                    });
                    slot
                }
            };
            fused[slot].score += 1.0 / (RRF_K + position as f64 + 1.0);
            if !fused[slot].via.contains(&lane.kind) {
                fused[slot].via.push(lane.kind);
            }
        }
    }
    for item in &mut fused {
        if item.via.contains(&"keyword") && item.via.contains(&"semantic") {
            item.score += DOUBLE_HIT_BONUS;
        }
    }
    fused.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(Ordering::Equal));
    Ok(fused
        .into_iter()
        .map(|item| RankedHit {
            doc_index: item.doc_index,
            body: item.body,
            via: item.via,
        })
        .collect())
}
