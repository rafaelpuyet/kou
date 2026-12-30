use std::fmt::Write as _;

use sha2::{Digest, Sha256};

pub const MAX_FILE_CHARS: usize = 200_000;
pub const MAX_LINE_TEXT: usize = 500;

/// Head+tail truncation: the end is where errors and summaries live.
pub fn truncate(text: &str, max_chars: usize) -> String {
    let len = text.chars().count();
    if len <= max_chars {
        return text.to_owned();
    }
    let head = ((max_chars as f64) * 0.4).floor() as usize;
    let tail = max_chars.saturating_sub(head);
    let removed = len - max_chars;
    let head_text: String = text.chars().take(head).collect();
    let tail_text: String = text.chars().skip(len - tail).collect();
    format!("{head_text}\n\n[...truncated {removed} chars...]\n\n{tail_text}")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LineEnding {
    Lf,
    Crlf,
}

pub fn environment_line_ending() -> LineEnding {
    if cfg!(windows) {
        LineEnding::Crlf
    } else {
        LineEnding::Lf
    }
}

pub fn detect_line_ending(text: &str, fallback: LineEnding) -> LineEnding {
    let crlf = text.matches("\r\n").count();
    let lf = text.matches('\n').count().saturating_sub(crlf);
    if crlf > lf {
        LineEnding::Crlf
    } else if lf > crlf {
        LineEnding::Lf
    } else {
        fallback
    }
}

/// Rewrites CRLF/LF newlines to `eol`, leaving lone `\r` untouched.
pub fn with_line_ending(text: &str, eol: LineEnding) -> String {
    let lf = text.replace("\r\n", "\n");
    match eol {
        LineEnding::Lf => lf,
        LineEnding::Crlf => lf.replace('\n', "\r\n"),
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for byte in digest {
        let _ = write!(out, "{byte:02x}");
    }
    out
}
