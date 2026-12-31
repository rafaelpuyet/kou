//! Routine titles: stable protocol codes for built-in notices and readable fallbacks.

pub fn one_line(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn notice_kind(name: &str) -> Option<&str> {
    let rest = name.strip_prefix("dreaming-")?;
    let (kind, date) = rest.split_once('-')?;
    if kind != "morning" && kind != "urgent" {
        return None;
    }
    let mut parts = date.split('-');
    let day = parts.next()?;
    let month = parts.next()?;
    let year = parts.next()?;
    if parts.next().is_some()
        || day.len() != 2
        || month.len() != 2
        || year.len() != 4
        || !day.bytes().all(|byte| byte.is_ascii_digit())
        || !month.bytes().all(|byte| byte.is_ascii_digit())
        || !year.bytes().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    Some(kind)
}

pub fn routine_title_code(name: &str, title: Option<&str>) -> Option<&'static str> {
    if !one_line(title.unwrap_or("")).is_empty() {
        return None;
    }
    if let Some(kind) = notice_kind(name) {
        return Some(if kind == "morning" {
            "morning-briefing"
        } else {
            "urgent-notice"
        });
    }
    match name {
        "dreaming" => Some("dreaming"),
        "journal-close" => Some("journal-close"),
        "todo_followup" => Some("todo-review"),
        _ => None,
    }
}

pub fn routine_title(name: &str, title: Option<&str>) -> String {
    let label = one_line(title.unwrap_or(""));
    if !label.is_empty() {
        return label;
    }
    if let Some(kind) = notice_kind(name) {
        return if kind == "morning" {
            "Morning briefing".to_owned()
        } else {
            "Urgent notice".to_owned()
        };
    }
    let words = name
        .replace(['_', '-'], " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut chars = words.chars();
    match chars.next() {
        None => String::new(),
        Some(first) => first.to_uppercase().chain(chars).collect(),
    }
}
