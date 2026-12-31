use super::Span;

fn unicode_replacement(ch: char) -> Option<&'static str> {
    match ch {
        '\u{201c}' | '\u{201d}' => Some("\""),
        '\u{2018}' | '\u{2019}' => Some("'"),
        '\u{2014}' => Some("--"),
        '\u{2013}' | '\u{2212}' => Some("-"),
        '\u{2026}' => Some("..."),
        '\u{00a0}' | '\u{2000}'..='\u{200a}' | '\u{202f}' | '\u{205f}' | '\u{3000}' => Some(" "),
        _ => None,
    }
}

pub(super) fn unicode_normalize(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match unicode_replacement(ch) {
            Some(replacement) => out.push_str(replacement),
            None => out.push(ch),
        }
    }
    out
}

/// JavaScript treats the byte-order mark as whitespace, unlike Unicode's White_Space property.
pub(super) fn trim_js(text: &str) -> &str {
    text.trim_matches(|ch: char| ch.is_whitespace() || ch == '\u{FEFF}')
}

pub(super) fn without_boundaries(text: &str) -> &str {
    text.trim_start_matches([' ', '\t', '\r'])
        .trim_end_matches([' ', '\t', '\r'])
}

pub(super) fn strip_indent(text: &str) -> &str {
    text.trim_start_matches([' ', '\t'])
}

pub(super) fn find_substring(haystack: &str, needle: &str) -> Vec<Span> {
    if needle.is_empty() {
        return Vec::new();
    }
    let mut spans = Vec::new();
    let mut offset = 0;
    while let Some(position) = haystack[offset..].find(needle) {
        let start = offset + position;
        let end = start + needle.len();
        spans.push(Span { start, end });
        offset = end;
    }
    spans
}

pub(super) fn line_starts(lines: &[&str]) -> Vec<usize> {
    let mut starts = Vec::with_capacity(lines.len());
    let mut offset = 0;
    for line in lines {
        starts.push(offset);
        offset += line.len() + 1;
    }
    starts
}

pub(super) fn spans_by_lines<F>(content: &str, pattern: &str, equal: F) -> Vec<Span>
where
    F: Fn(&str, &str, usize, usize) -> bool,
{
    let content_lines: Vec<&str> = content.split('\n').collect();
    let mut pattern_lines: Vec<&str> = pattern.split('\n').collect();
    if pattern_lines.len() > 1 && pattern_lines.last() == Some(&"") {
        pattern_lines.pop();
    }
    let n = pattern_lines.len();
    if n == 0 || n > content_lines.len() {
        return Vec::new();
    }
    let starts = line_starts(&content_lines);
    let mut spans = Vec::new();
    for i in 0..=content_lines.len() - n {
        if !(0..n).all(|j| equal(content_lines[i + j], pattern_lines[j], j, n)) {
            continue;
        }
        let last = i + n - 1;
        spans.push(Span {
            start: starts[i],
            end: starts[last] + content_lines[last].len(),
        });
    }
    spans
}

pub(super) fn unescape_pattern(pattern: &str) -> String {
    pattern
        .replace("\\n", "\n")
        .replace("\\t", "\t")
        .replace("\\r", "\r")
}

fn collapse_map(original: &str) -> (String, Vec<usize>) {
    let mut norm = String::new();
    let mut map = Vec::new();
    let mut i = 0;
    while i < original.len() {
        let Some(ch) = original[i..].chars().next() else {
            break;
        };
        map.push(i);
        if ch == ' ' || ch == '\t' {
            norm.push(' ');
            while i < original.len() && matches!(original.as_bytes()[i], b' ' | b'\t') {
                i += 1;
            }
        } else {
            norm.push(ch);
            i += ch.len_utf8();
        }
    }
    map.push(original.len());
    (norm, map)
}

fn collapse_ws(text: &str) -> String {
    collapse_map(text).0
}

fn unicode_map(original: &str) -> (String, Vec<usize>) {
    let mut norm = String::new();
    let mut map = Vec::new();
    for (i, ch) in original.char_indices() {
        match unicode_replacement(ch) {
            Some(replacement) => {
                for _ in replacement.chars() {
                    map.push(i);
                }
                norm.push_str(replacement);
            }
            None => {
                map.push(i);
                norm.push(ch);
            }
        }
    }
    map.push(original.len());
    (norm, map)
}

fn find_char_spans(haystack: &str, needle: &str) -> Vec<(usize, usize)> {
    let mut spans = Vec::new();
    if needle.is_empty() {
        return spans;
    }
    let mut offset = 0;
    while let Some(position) = haystack[offset..].find(needle) {
        let start = offset + position;
        let end = start + needle.len();
        let char_start = haystack[..start].chars().count();
        let char_end = haystack[..end].chars().count();
        spans.push((char_start, char_end));
        offset = end;
    }
    spans
}

fn map_spans(map: &[usize], spans: &[(usize, usize)]) -> Vec<Span> {
    let last = map.last().copied().unwrap_or(0);
    spans
        .iter()
        .filter_map(|&(start, end)| {
            let s = map.get(start).copied().unwrap_or(0);
            let e = if end >= map.len() { last } else { map[end] };
            (e >= s).then_some(Span { start: s, end: e })
        })
        .collect()
}

pub(super) fn whitespace_normalized_spans(content: &str, pattern: &str) -> Vec<Span> {
    let normalized_pattern = collapse_ws(pattern);
    if normalized_pattern.is_empty() {
        return Vec::new();
    }
    let (norm, map) = collapse_map(content);
    map_spans(&map, &find_char_spans(&norm, &normalized_pattern))
}

pub(super) fn unicode_normalized_spans(content: &str, pattern: &str) -> Vec<Span> {
    let normalized_pattern = unicode_normalize(pattern);
    let (norm, map) = unicode_map(content);
    if normalized_pattern.is_empty() || (normalized_pattern == pattern && norm == content) {
        return Vec::new();
    }
    map_spans(&map, &find_char_spans(&norm, &normalized_pattern))
}
