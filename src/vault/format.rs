//! Maps a stored credential value to what a field accepts. Card expiry is the ambiguous one:
//! selects list months/years in the page's own language, inputs expect "MM/YY", "MM/YYYY", "MMYY".
use std::collections::HashSet;
use std::sync::LazyLock;

use regex::Regex;

use super::detector::{DetectedField, ExpiryPart, FieldType, compact};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StoredValue {
    pub month: u32,
    pub year: u32,
}

// English + Spanish + Portuguese + German; short forms first per month, matched accent/case-free.
const MONTH_ALIASES: [&[&str]; 12] = [
    &["jan", "january", "ene", "enero", "janeiro", "januar"],
    &["feb", "february", "febrero", "fevereiro", "februar"],
    &["mar", "march", "marzo", "marco", "marz", "maerz"],
    &["apr", "april", "abril"],
    &["may", "mayo", "mai", "maio"],
    &["jun", "june", "junio", "junho", "juni"],
    &["jul", "july", "julio", "julho", "juli"],
    &["aug", "august", "agosto"],
    &[
        "sep",
        "sept",
        "september",
        "septiembre",
        "setiembre",
        "set",
        "setembro",
    ],
    &[
        "oct", "october", "octubre", "out", "outubro", "okt", "oktober",
    ],
    &["nov", "november", "noviembre", "novembro"],
    &["dec", "december", "diciembre", "dez", "dezembro"],
];

static HINT_STRIP_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"mm|yyyy|yy|aaaa|aa").expect("hint strip regex"));
static SEP_SLASH_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\s+/\s+").expect("slash spacing regex"));
static SEP_DASH_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\s+-\s+").expect("dash spacing regex"));
static BRACE_FOUR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\{\s*4\s*\}").expect("brace four regex"));

fn pad2(number: u32) -> String {
    format!("{number:02}")
}

/// The option value naming the stored month.
pub fn match_month_option(month: u32, options: &[super::detector::SelectOption]) -> Option<String> {
    let mut candidates: HashSet<String> = HashSet::new();
    candidates.insert(compact(&month.to_string()));
    candidates.insert(compact(&pad2(month)));
    if (1..=12).contains(&month) {
        for alias in MONTH_ALIASES[month as usize - 1] {
            candidates.insert(compact(alias));
        }
    }
    for option in options {
        if candidates.contains(&compact(&option.value))
            || candidates.contains(&compact(&option.label))
        {
            return Some(option.value.clone());
        }
    }
    None
}

/// The option value naming the stored year.
pub fn match_year_option(year: u32, options: &[super::detector::SelectOption]) -> Option<String> {
    let candidates: HashSet<String> = [compact(&year.to_string()), compact(&pad2(year % 100))]
        .into_iter()
        .collect();
    for option in options {
        if candidates.contains(&compact(&option.value))
            || candidates.contains(&compact(&option.label))
        {
            return Some(option.value.clone());
        }
    }
    None
}

fn pick_separator(hint: &str) -> String {
    if hint.trim().is_empty() {
        return "/".to_owned();
    }
    let rest = HINT_STRIP_RE.replace_all(hint, "");
    if rest.contains('/') {
        return if SEP_SLASH_RE.is_match(&rest) {
            " / ".to_owned()
        } else {
            "/".to_owned()
        };
    }
    if rest.contains('-') {
        return if SEP_DASH_RE.is_match(&rest) {
            " - ".to_owned()
        } else {
            "-".to_owned()
        };
    }
    if rest.contains('.') {
        return ".".to_owned();
    }
    if rest.trim().is_empty() {
        String::new()
    } else {
        " ".to_owned()
    }
}

pub fn format_value(stored: StoredValue, field: &DetectedField) -> String {
    format_expiry(Some(stored.month), Some(stored.year), field)
}

/// Expiry formatting shared by the injector; an unreadable stored part stays empty.
pub(crate) fn format_expiry(
    month: Option<u32>,
    year: Option<u32>,
    field: &DetectedField,
) -> String {
    if field.field_type != FieldType::CardExpiry {
        return String::new();
    }

    if field.input_type == "select" {
        let options = field.options.as_deref().unwrap_or(&[]);
        if let Some(month) = month
            && let Some(value) = match_month_option(month, options)
        {
            return value;
        }
        if let Some(year) = year
            && let Some(value) = match_year_option(year, options)
        {
            return value;
        }
        return String::new();
    }

    let hint = format!(
        "{} {}",
        field.placeholder.as_deref().unwrap_or(""),
        field.pattern.as_deref().unwrap_or("")
    )
    .to_lowercase();
    let placeholder = field
        .placeholder
        .as_deref()
        .unwrap_or("")
        .trim()
        .to_lowercase();
    let month_text = month.map(pad2).unwrap_or_default();
    let two_digit = year.map(|value| pad2(value % 100)).unwrap_or_default();
    let four_digit = year.map(|value| value.to_string()).unwrap_or_default();
    if field.part == Some(ExpiryPart::Month) {
        return month_text;
    }
    if field.part == Some(ExpiryPart::Year) {
        return if field.max_length == Some(2) || matches!(placeholder.as_str(), "yy" | "aa") {
            two_digit
        } else {
            four_digit
        };
    }
    // Split month/year inputs announce themselves with a bare placeholder.
    if placeholder == "mm" || placeholder == "mes" {
        return month_text;
    }
    if matches!(placeholder.as_str(), "yy" | "aa") {
        return two_digit;
    }
    if matches!(placeholder.as_str(), "yyyy" | "aaaa") {
        return four_digit;
    }

    let use_four = hint.contains("yyyy") || hint.contains("aaaa") || BRACE_FOUR_RE.is_match(&hint);
    format!(
        "{}{}{}",
        month_text,
        pick_separator(&hint),
        if use_four { four_digit } else { two_digit }
    )
}
