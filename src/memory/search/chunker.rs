// Markdown chunking: by heading sections; oversized ones sub-split by paragraph with one
// paragraph of overlap. Deterministic, no LLM.
use std::sync::LazyLock;

use regex::Regex;

use crate::memory::sha256_hex;

pub const SECTION_MAX_CHARS: usize = 1300;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextSection {
    pub heading: String,
    pub body: String,
}

/// Stable across re-indexes: the hash of the chunk's own location, not a counter.
pub fn chunk_id(relative_path: &str, heading: &str, index: usize) -> String {
    sha256_hex(&format!("{relative_path}\0{heading}\0{index}"))[..16].to_owned()
}

static HEADING_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(#{1,4})\s+(.*)$").expect("heading regex"));
static PARAGRAPH_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\n\s*\n").expect("paragraph regex"));

/// Split by #{1,4} headings; a section over `max_chars` is sub-split by blank lines (never
/// mid-word) with one paragraph of overlap, so a fact on a boundary is still retrievable.
pub fn split_sections(text: &str, max_chars: usize) -> Vec<TextSection> {
    let normalized = text.replace("\r\n", "\n");
    let lines: Vec<&str> = normalized.split('\n').collect();
    let mut sections: Vec<TextSection> = Vec::new();
    let mut stack: Vec<(usize, String)> = Vec::new();
    let mut current: Vec<&str> = Vec::new();

    let flush =
        |stack: &[(usize, String)], current: &mut Vec<&str>, sections: &mut Vec<TextSection>| {
            let body = current.join("\n").trim().to_owned();
            if !body.is_empty() {
                let heading = stack
                    .iter()
                    .map(|(_, title)| title.as_str())
                    .collect::<Vec<_>>()
                    .join(" › ");
                sections.push(TextSection { heading, body });
            }
            current.clear();
        };

    for line in lines {
        if let Some(capture) = HEADING_RE.captures(line.trim()) {
            flush(&stack, &mut current, &mut sections);
            let level = capture[1].len();
            let title = capture[2].trim().to_owned();
            while stack.last().is_some_and(|(last, _)| *last >= level) {
                stack.pop();
            }
            stack.push((level, title));
            current.push(line);
        } else {
            current.push(line);
        }
    }
    flush(&stack, &mut current, &mut sections);

    let mut out = Vec::new();
    for section in sections {
        if section.body.chars().count() <= max_chars {
            out.push(section);
            continue;
        }
        let paragraphs: Vec<&str> = PARAGRAPH_RE
            .split(&section.body)
            .map(|paragraph| paragraph.trim())
            .filter(|paragraph| !paragraph.is_empty())
            .collect();
        if paragraphs.len() <= 1 {
            out.push(section);
            continue;
        }
        let mut window: Vec<&str> = Vec::new();
        let mut window_len = 0usize;
        for paragraph in paragraphs {
            let extra = (if window.is_empty() { 0 } else { 2 }) + paragraph.chars().count();
            if !window.is_empty() && window_len + extra > max_chars {
                out.push(TextSection {
                    heading: section.heading.clone(),
                    body: window.join("\n\n"),
                });
                let last = *window.last().expect("non-empty window");
                window = vec![last, paragraph];
                window_len = last.chars().count() + 2 + paragraph.chars().count();
            } else {
                window.push(paragraph);
                window_len += extra;
            }
        }
        if !window.is_empty() {
            out.push(TextSection {
                heading: section.heading.clone(),
                body: window.join("\n\n"),
            });
        }
    }
    out
}

/// The text actually embedded: path + heading give the address, the body the fact.
pub fn chunk_text(relative_path: &str, section: &TextSection) -> String {
    let prefix = if section.heading.is_empty() {
        format!("[{relative_path}]")
    } else {
        format!("[{relative_path} › {}]", section.heading)
    };
    format!("{prefix}\n{}", section.body)
}
