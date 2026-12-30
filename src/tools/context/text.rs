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
