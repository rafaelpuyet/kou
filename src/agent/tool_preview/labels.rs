// Emoji and humanized labels used by tool previews and progress lines.
use std::sync::LazyLock;

use regex::Regex;

const TOOL_EMOJI: &[(&str, &str)] = &[
    ("read", "\u{1F4D6}"),
    ("write", "\u{1F4DD}"),
    ("edit", "\u{270F}\u{FE0F}"),
    ("bash", "\u{1F4BB}"),
    ("web_fetch", "\u{1F310}"),
    ("web_search", "\u{1F50D}"),
    ("search_files", "\u{1F50D}"),
    ("search_history", "\u{1F50E}"),
    ("routine", "\u{23F0}"),
    ("transcribe", "\u{1F3A4}"),
    ("process_manage", "\u{2699}\u{FE0F}"),
    ("browser", "\u{1F310}"),
    ("skill", "\u{1F9E9}"),
    ("delegate_task", "\u{1F916}"),
    ("gmail", "\u{2709}\u{FE0F}"),
    ("calendar", "\u{1F4C5}"),
];

pub fn tool_emoji(tool: &str) -> &'static str {
    TOOL_EMOJI
        .iter()
        .find(|(name, _)| *name == tool)
        .map(|(_, emoji)| *emoji)
        .unwrap_or("\u{26A1}")
}

static DREAMING_NOTICE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^dreaming-(morning|urgent)-\d{2}-\d{2}-\d{4}$").expect("routine title regex")
});

/// Title for a routine: the explicit one, else the shipped name or a humanized id.
pub fn routine_title(name: &str, title: &str) -> String {
    let label = title.split_whitespace().collect::<Vec<_>>().join(" ");
    if !label.trim().is_empty() {
        return label;
    }
    if let Some(captures) = DREAMING_NOTICE_RE.captures(name) {
        return match &captures[1] {
            "morning" => "Morning briefing".to_owned(),
            _ => "Urgent notice".to_owned(),
        };
    }
    let words: String = name
        .split(['_', '-'])
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let mut chars = words.chars();
    let first = chars
        .next()
        .map(|ch| ch.to_uppercase().collect::<String>())
        .unwrap_or_default();
    format!("{first}{}", chars.as_str())
}
