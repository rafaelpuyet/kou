//! Small text helpers shared across surfaces: whitespace collapse, clipping and line endings.

/// Line ending style a text file uses.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LineEnding {
    Lf,
    Crlf,
}

impl LineEnding {
    pub fn as_str(self) -> &'static str {
        match self {
            LineEnding::Lf => "\n",
            LineEnding::Crlf => "\r\n",
        }
    }
}

pub fn strip_ansi(text: &str) -> String {
    crate::tools::process::system::strip_ansi(text)
}

/// The line ending of the environment running the product.
pub fn environment_line_ending() -> LineEnding {
    if cfg!(windows) {
        LineEnding::Crlf
    } else {
        LineEnding::Lf
    }
}

/// The line ending `text` already uses; a tie or no newline falls back to `fallback`.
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

/// Collapses every whitespace run to a single space and trims.
pub fn one_line(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Tail-truncates to `max` chars with an ellipsis (keeps the beginning).
pub fn clip(text: &str, max: usize) -> String {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= max {
        return text.to_owned();
    }
    let keep = max.saturating_sub(1).max(1).min(chars.len());
    format!("{}…", chars[..keep].iter().collect::<String>())
}

/// Tail-truncates to `max` chars on a word boundary (ellipsis included).
pub fn clip_words(text: &str, max: usize) -> String {
    if max == 0 {
        return String::new();
    }
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= max {
        return text.to_owned();
    }
    if max == 1 {
        return "…".to_owned();
    }
    let mut cut = max - 1;
    if cut < chars.len()
        && chars[cut] != ' '
        && chars[cut - 1] != ' '
        && let Some(space) = chars[..cut - 1].iter().rposition(|&ch| ch == ' ')
        && space > 0
    {
        cut = space;
    }
    let head: String = chars[..cut].iter().collect();
    format!("{}…", head.trim_end())
}
