use base64::Engine;
use regex::Regex;

/// Clips by scalar values, ending the cut text with an ellipsis.
pub(super) fn clip(value: &str, max: usize) -> (String, bool) {
    let count = value.chars().count();
    if count <= max {
        return (value.to_owned(), false);
    }
    let mut text: String = value.chars().take(max.saturating_sub(1)).collect();
    text.push('…');
    (text, true)
}

pub(super) fn decode_base64_url(data: &str) -> String {
    if data.is_empty() {
        return String::new();
    }
    let trimmed = data.trim_end_matches('=');
    base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(trimmed)
        .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
        .unwrap_or_default()
}

pub(super) fn html_to_text(html: &str) -> String {
    let mut text = html.to_owned();
    for (pattern, replacement) in [
        (r"(?is)<script[\s\S]*?</script>", " "),
        (r"(?is)<style[\s\S]*?</style>", " "),
        (r"(?i)<br\s*/?>", "\n"),
        (r"(?i)</(?:p|div|li|tr|h[1-6])>", "\n"),
        (r"<[^>]+>", " "),
    ] {
        let regex = Regex::new(pattern).expect("valid html pattern");
        text = regex.replace_all(&text, replacement).into_owned();
    }
    for (pattern, replacement) in [
        (r"(?i)&nbsp;", " "),
        (r"(?i)&amp;", "&"),
        (r"(?i)&lt;", "<"),
        (r"(?i)&gt;", ">"),
        (r"(?i)&#39;", "'"),
        (r"(?i)&quot;", "\""),
        (r"[ \t]+", " "),
        (r"\n\s*\n+", "\n\n"),
    ] {
        let regex = Regex::new(pattern).expect("valid text pattern");
        text = regex.replace_all(&text, replacement).into_owned();
    }
    text.trim().to_owned()
}
