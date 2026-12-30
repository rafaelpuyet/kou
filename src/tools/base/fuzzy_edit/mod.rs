mod similarity;
mod text_match;

use super::text::{LineEnding, detect_line_ending, environment_line_ending, with_line_ending};
use similarity::{block_anchor_spans, context_aware_spans};
use text_match::{
    find_substring, spans_by_lines, strip_indent, trim_js, unescape_pattern,
    unicode_normalized_spans, whitespace_normalized_spans, without_boundaries,
};

const IDENTICAL_STRINGS_ERROR: &str = "oldText and newText are identical; specify existing text in oldText and replacement in newText.";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Span {
    pub(super) start: usize,
    pub(super) end: usize,
}

pub struct FuzzyEditResult {
    pub content: String,
    pub strategy: &'static str,
    pub no_change: bool,
}

pub fn apply_fuzzy_edit(
    content: &str,
    old_text: &str,
    new_text: &str,
) -> Result<FuzzyEditResult, String> {
    if old_text.is_empty() {
        return Err("oldText is empty; provide the existing text to replace".to_owned());
    }
    if trim_js(old_text).is_empty() {
        return Err("oldText is only whitespace; provide non-blank text".to_owned());
    }
    if old_text == new_text {
        return Err(IDENTICAL_STRINGS_ERROR.to_owned());
    }
    let eol = detect_line_ending(content, environment_line_ending());
    let result = apply_fuzzy_edit_lf(
        &with_line_ending(content, LineEnding::Lf),
        &with_line_ending(old_text, LineEnding::Lf),
        &with_line_ending(new_text, LineEnding::Lf),
    )?;
    if result.no_change {
        return Ok(FuzzyEditResult {
            content: content.to_owned(),
            strategy: result.strategy,
            no_change: true,
        });
    }
    Ok(FuzzyEditResult {
        content: with_line_ending(&result.content, eol),
        strategy: result.strategy,
        no_change: false,
    })
}

fn apply_fuzzy_edit_lf(
    content: &str,
    old_text: &str,
    new_text: &str,
) -> Result<FuzzyEditResult, String> {
    let exact = find_substring(content, old_text);
    if exact.len() == 1 {
        let span = exact[0];
        return Ok(FuzzyEditResult {
            content: replace_span(content, span, new_text),
            strategy: "exact",
            no_change: false,
        });
    }
    if exact.len() > 1 {
        return Err(format!(
            "oldText appears {} times (exact match); single match required",
            exact.len()
        ));
    }

    let steps = [
        "line_trimmed",
        "whitespace_normalized",
        "indentation_flexible",
        "escape_normalized",
        "trimmed_boundary",
        "unicode_normalized",
        "block_anchor",
        "context_aware",
    ];
    for name in steps {
        let spans = match name {
            "line_trimmed" => {
                spans_by_lines(content, old_text, |c, p, _, _| trim_js(c) == trim_js(p))
            }
            "whitespace_normalized" => whitespace_normalized_spans(content, old_text),
            "indentation_flexible" => spans_by_lines(content, old_text, |c, p, _, _| {
                strip_indent(c) == strip_indent(p)
            }),
            "escape_normalized" => {
                let unescaped = unescape_pattern(old_text);
                if unescaped == old_text {
                    Vec::new()
                } else {
                    find_substring(content, &unescaped)
                }
            }
            "trimmed_boundary" => spans_by_lines(content, old_text, |c, p, j, n| {
                if j == 0 || j == n - 1 {
                    without_boundaries(c) == without_boundaries(p)
                } else {
                    c == p
                }
            }),
            "unicode_normalized" => unicode_normalized_spans(content, old_text),
            "block_anchor" => block_anchor_spans(content, old_text),
            "context_aware" => context_aware_spans(content, old_text),
            _ => Vec::new(),
        };
        if spans.is_empty() {
            continue;
        }
        if spans.len() > 1 {
            return Err(format!(
                "oldText matches {} regions ({name}); single match required",
                spans.len()
            ));
        }
        return Ok(FuzzyEditResult {
            content: replace_span(content, spans[0], new_text),
            strategy: name,
            no_change: false,
        });
    }

    // Already applied, checked only after every matching strategy missed.
    if trim_js(new_text).chars().count() >= 8
        && content.contains(new_text)
        && !content.contains(old_text)
    {
        return Ok(FuzzyEditResult {
            content: content.to_owned(),
            strategy: "already_applied",
            no_change: true,
        });
    }
    Err("oldText not found (neither exact nor fuzzy)".to_owned())
}

fn replace_span(content: &str, span: Span, replacement: &str) -> String {
    format!(
        "{}{}{}",
        &content[..span.start],
        replacement,
        &content[span.end..]
    )
}
