use std::collections::{BTreeSet, HashMap};

use super::Span;
use super::text_match::{line_starts, trim_js, unicode_normalize};

/// Ratcliff/Obershelp similarity in [0,1], matching difflib's SequenceMatcher ratio.
fn similarity_ratio(a: &str, b: &str) -> f64 {
    if a == b {
        return 1.0;
    }
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let total = a.len() + b.len();
    if total == 0 {
        return 1.0;
    }
    let mut b2j: HashMap<char, Vec<usize>> = HashMap::new();
    for (i, &ch) in b.iter().enumerate() {
        b2j.entry(ch).or_default().push(i);
    }
    // difflib autojunk ignores characters that dominate a long sequence.
    if b.len() >= 200 {
        let ntest = b.len() / 100 + 1;
        b2j.retain(|_, positions| positions.len() <= ntest);
    }
    let longest_match = |alo: usize, ahi: usize, blo: usize, bhi: usize| {
        let mut best_i = alo;
        let mut best_j = blo;
        let mut best_size = 0usize;
        let mut j2len: HashMap<usize, usize> = HashMap::new();
        for (i, &ch) in a.iter().enumerate().take(ahi).skip(alo) {
            let mut next: HashMap<usize, usize> = HashMap::new();
            if let Some(positions) = b2j.get(&ch) {
                for &j in positions {
                    if j < blo {
                        continue;
                    }
                    if j >= bhi {
                        break;
                    }
                    let k = j2len.get(&j.wrapping_sub(1)).copied().unwrap_or(0) + 1;
                    next.insert(j, k);
                    if k > best_size {
                        best_i = i + 1 - k;
                        best_j = j + 1 - k;
                        best_size = k;
                    }
                }
            }
            j2len = next;
        }
        while best_i > alo && best_j > blo && a[best_i - 1] == b[best_j - 1] {
            best_i -= 1;
            best_j -= 1;
            best_size += 1;
        }
        while best_i + best_size < ahi
            && best_j + best_size < bhi
            && a[best_i + best_size] == b[best_j + best_size]
        {
            best_size += 1;
        }
        (best_i, best_j, best_size)
    };

    let mut blocks: Vec<(usize, usize, usize)> = Vec::new();
    let mut queue = vec![(0usize, a.len(), 0usize, b.len())];
    while let Some((alo, ahi, blo, bhi)) = queue.pop() {
        let (i, j, k) = longest_match(alo, ahi, blo, bhi);
        if k == 0 {
            continue;
        }
        blocks.push((i, j, k));
        if alo < i && blo < j {
            queue.push((alo, i, blo, j));
        }
        if i + k < ahi && j + k < bhi {
            queue.push((i + k, ahi, j + k, bhi));
        }
    }
    blocks.sort_unstable();

    let mut matches = 0usize;
    let mut i1 = 0;
    let mut j1 = 0;
    let mut k1 = 0;
    for (i2, j2, k2) in blocks {
        if i1 + k1 == i2 && j1 + k1 == j2 {
            k1 += k2;
        } else {
            if k1 > 0 {
                matches += k1;
            }
            i1 = i2;
            j1 = j2;
            k1 = k2;
        }
    }
    if k1 > 0 {
        matches += k1;
    }
    (2.0 * matches as f64) / total as f64
}

fn line_window_spans(content_lines: &[&str], n: usize, indices: &[usize]) -> Vec<Span> {
    let starts = line_starts(content_lines);
    indices
        .iter()
        .map(|&i| {
            let last = i + n - 1;
            Span {
                start: starts[i],
                end: starts[last] + content_lines[last].len(),
            }
        })
        .collect()
}

pub(super) fn block_anchor_spans(content: &str, pattern: &str) -> Vec<Span> {
    let normalized_pattern = unicode_normalize(pattern);
    let pattern_lines: Vec<&str> = normalized_pattern.split('\n').collect();
    if pattern_lines.len() < 2 {
        return Vec::new();
    }
    let first_line = trim_js(pattern_lines[0]);
    let last_line = trim_js(pattern_lines[pattern_lines.len() - 1]);
    let n = pattern_lines.len();
    let content_lines: Vec<&str> = content.split('\n').collect();
    let normalized_content = unicode_normalize(content);
    let norm_content_lines: Vec<&str> = normalized_content.split('\n').collect();
    if n > content_lines.len() {
        return Vec::new();
    }
    let mut potential = BTreeSet::new();
    if norm_content_lines.len() >= n {
        for i in 0..=norm_content_lines.len() - n {
            if trim_js(norm_content_lines[i]) == first_line
                && trim_js(norm_content_lines[i + n - 1]) == last_line
            {
                potential.insert(i);
            }
        }
    }
    let threshold = if potential.len() == 1 { 0.5 } else { 0.7 };
    let pattern_middle = pattern_lines[1..n - 1].join("\n");
    let mut accepted = Vec::new();
    for i in potential {
        if n <= 2 {
            accepted.push(i);
        } else {
            let content_middle = norm_content_lines[i + 1..i + n - 1].join("\n");
            if similarity_ratio(&content_middle, &pattern_middle) >= threshold {
                accepted.push(i);
            }
        }
    }
    line_window_spans(&content_lines, n, &accepted)
}

pub(super) fn context_aware_spans(content: &str, pattern: &str) -> Vec<Span> {
    let pattern_lines: Vec<&str> = pattern.split('\n').collect();
    let content_lines: Vec<&str> = content.split('\n').collect();
    let n = pattern_lines.len();
    if n > content_lines.len() {
        return Vec::new();
    }
    let first_pattern = trim_js(pattern_lines[0]);
    let last_pattern = trim_js(pattern_lines[n - 1]);
    let sim = |a: &str, b: &str| {
        if a == b { 1.0 } else { similarity_ratio(a, b) }
    };
    let mut accepted = Vec::new();
    for i in 0..=content_lines.len() - n {
        let block = &content_lines[i..i + n];
        if sim(first_pattern, trim_js(block[0])) < 0.8 {
            continue;
        }
        if sim(last_pattern, trim_js(block[n - 1])) < 0.8 {
            continue;
        }
        let all_similar = pattern_lines.iter().enumerate().all(|(j, line)| {
            let trimmed = trim_js(line);
            trimmed.is_empty() || sim(trimmed, trim_js(block[j])) >= 0.8
        });
        if all_similar {
            accepted.push(i);
        }
    }
    line_window_spans(&content_lines, n, &accepted)
}
