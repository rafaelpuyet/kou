//! Reads which media modalities a provider error explicitly calls unsupported.
use std::sync::LazyLock;

use regex::Regex;

use super::model_media::MediaModality;
use super::stream::StreamError;

fn named_modalities() -> &'static [(MediaModality, Regex)] {
    static PATTERNS: LazyLock<Vec<(MediaModality, Regex)>> = LazyLock::new(|| {
        vec![
            (
                MediaModality::Image,
                Regex::new(r"(?i)\b(?:images?|vision|image_url|visual)\b").expect("image regex"),
            ),
            (
                MediaModality::Audio,
                Regex::new(r"(?i)\b(?:audio|input_audio|speech|voice)\b").expect("audio regex"),
            ),
            (
                MediaModality::Video,
                Regex::new(r"(?i)\b(?:videos?|video_url)\b").expect("video regex"),
            ),
            (
                MediaModality::Document,
                Regex::new(r"(?i)\b(?:documents?|pdfs?|files?)\b").expect("document regex"),
            ),
        ]
    });
    &PATTERNS
}

fn support_signals() -> &'static Vec<Regex> {
    static PATTERNS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
        [
            r"(?i)\bnot\s+support(?:ed|s)?\b",
            r"(?i)\b(?:doesn'?t|does\s+not|don'?t|do\s+not)\s+support\b",
            r"(?i)\bnot\s+(?:accepted|allowed|available|permitted)\b",
            r"(?i)\b(?:cannot|can'?t)\s+(?:accept|process|handle|use|read|take)\b",
            r"(?i)\b(?:doesn'?t|does\s+not)\s+(?:accept|allow|permit|take)\b",
            r"(?i)\bunsupported\b",
            r"(?i)\bunknown\s+variant\b",
            r"(?i)\b(?:invalid|unknown|unsupported)\s+(?:content\s+)?(?:type|variant|part)\b",
            r"(?i)\bonly\s+supports?\s+(?:text|plain\s+text)\b",
            r"(?i)\bsupports?\s+only\s+(?:text|plain\s+text)\b",
            r"(?i)\btext[- ]only\b",
            r"(?i)\bonly\s+supported\s+by\s+(?:certain|some|select|specific|vision)\b",
            r"(?i)\bno\s+(?:available\s+)?(?:endpoints?|models?|providers?|routes?)\b[^.\n]{0,80}\b(?:support|accept|capable)\b",
        ]
        .into_iter()
        .map(|pattern| Regex::new(pattern).expect("support signal regex"))
        .collect()
    });
    &PATTERNS
}

fn text_only_signal() -> &'static Regex {
    static PATTERN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?i)\b(?:only\s+supports?|supports?\s+only)\s+(?:plain\s+)?text\b|\btext[- ]only\b",
        )
        .expect("text only regex")
    });
    &PATTERN
}

fn invalid_data() -> &'static Regex {
    static PATTERN: LazyLock<Regex> = LazyLock::new(|| {
        let parts = [
            r"\b(?:invalid|corrupt(?:ed)?|malformed|unreadable|undecodable)\s+(?:image|audio|video|file|media|pdf)\b",
            r"\b(?:image|audio|video|file|media|pdf)\s+(?:data|bytes|format|encoding|contents?)\s+(?:is|was|are|were)?\s*(?:invalid|corrupt|malformed|unsupported|not\s+supported)\b",
            r"\b(?:unsupported|invalid|unknown)\s+(?:image|audio|video|file|media|pdf)\s+(?:format|type|encoding|variant)\b",
            r"\bfailed\s+to\s+(?:decode|process|parse|read|load)\s+(?:the\s+)?(?:image|audio|video|file|media|pdf)\b",
            r"\bdata\s+is\s+invalid\b",
        ];
        Regex::new(&format!("(?i){}", parts.join("|"))).expect("invalid data regex")
    });
    &PATTERN
}

fn non_modality_failure() -> &'static Regex {
    static PATTERN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\b(?:rate\s*limit|too\s+many\s+requests|quota|overload\w*|capacity|timeout|timed\s+out|deadline|context\s+(?:length|window)|maximum\s+context|payload\s+too\s+large|request\s+too\s+large|unauthori[sz]ed|forbidden|authentication|api\s+key)\b")
            .expect("non modality regex")
    });
    &PATTERN
}

pub fn error_status(error: &StreamError) -> Option<u16> {
    error.status
}

pub fn error_text(error: &StreamError) -> String {
    error.message.clone()
}

fn split_clauses(text: &str) -> Vec<&str> {
    let mut clauses = Vec::new();
    for line in text.split(['\n', '\r']) {
        let mut start = 0;
        let bytes = line.as_bytes();
        let mut index = 0;
        while index < bytes.len() {
            if matches!(bytes[index], b'.' | b'!' | b'?') {
                let next = index + 1;
                if next >= bytes.len() || bytes[next].is_ascii_whitespace() {
                    clauses.push(&line[start..next]);
                    start = next;
                    while start < line.len() && bytes[start].is_ascii_whitespace() {
                        start += 1;
                    }
                    index = start;
                    continue;
                }
            }
            index += 1;
        }
        if start < line.len() {
            clauses.push(&line[start..]);
        }
    }
    clauses
}

/// Modalities that a provider error explicitly calls unsupported among those in the request.
pub fn unsupported_modalities(
    error: &StreamError,
    present: &[MediaModality],
) -> Option<Vec<MediaModality>> {
    let mut offered: Vec<MediaModality> = Vec::new();
    for modality in present {
        if !offered.contains(modality) {
            offered.push(*modality);
        }
    }
    if offered.is_empty() {
        return None;
    }
    if let Some(status) = error_status(error)
        && (matches!(status, 401 | 403 | 408 | 425 | 429) || status >= 500)
    {
        return None;
    }
    let text = error_text(error);
    if text.trim().is_empty() || non_modality_failure().is_match(&text) {
        return None;
    }
    let mut found: Vec<MediaModality> = Vec::new();
    let mut general = false;
    for clause in split_clauses(&text) {
        if clause.trim().is_empty() || invalid_data().is_match(clause) {
            continue;
        }
        if !support_signals()
            .iter()
            .any(|pattern| pattern.is_match(clause))
        {
            continue;
        }
        let mut named: Vec<MediaModality> = Vec::new();
        for (modality, pattern) in named_modalities() {
            if pattern.is_match(clause) {
                named.push(*modality);
            }
        }
        for modality in &named {
            if offered.contains(modality) && !found.contains(modality) {
                found.push(*modality);
            }
        }
        if named.is_empty() && text_only_signal().is_match(clause) {
            general = true;
        }
    }
    if !found.is_empty() {
        return Some(found);
    }
    general.then_some(offered)
}
