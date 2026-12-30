use std::collections::HashSet;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

use crate::view::text::js_number;

static DATE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}(?:T[0-9:.]+(?:Z|[+-][0-9]{2}:?[0-9]{2})?)?$")
        .expect("date regex")
});
static DECISIVE: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    ("to cc bcc recipient recipients attendee attendees guest guests member members email emails channel chat phone \
      command commands cmd code script sql query url urls uri link links host domain path paths file files filename filepath folder dir directory cwd \
      destination target amount total price cost")
        .split_whitespace()
        .collect()
});
/// Left out by the design, these stay out unless there is nothing else; anything else is shown.
static TECHNICAL: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    "id ids uuid format lang language locale timezone tz version encoding"
        .split_whitespace()
        .collect()
});
static CAMEL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"([a-z])([A-Z])").expect("camel regex"));
static NON_ALPHA: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[^a-z]+").expect("letter regex"));

#[derive(Debug)]
pub(super) struct Leaf {
    pub(super) path: String,
    pub(super) value: String,
    pub(super) decisive: bool,
    pub(super) technical: bool,
}

fn words(key: &str) -> Vec<String> {
    let spaced = CAMEL.replace_all(key, "$1 $2").to_lowercase();
    NON_ALPHA.split(&spaced).map(str::to_owned).collect()
}

fn is_digits(name: &str) -> bool {
    !name.is_empty() && name.bytes().all(|byte| byte.is_ascii_digit())
}

fn push_plain(path: &str, value: String, decisive: bool, key: &str, out: &mut Vec<Leaf>) {
    let last = words(key).pop().unwrap_or_default();
    out.push(Leaf {
        path: path.to_owned(),
        value,
        decisive,
        technical: TECHNICAL.contains(last.as_str()),
    });
}

pub(super) fn leaves(value: &Value, path: &str, decisive: bool, key: &str, out: &mut Vec<Leaf>) {
    match value {
        Value::Null => {}
        Value::String(text) if text.is_empty() => {}
        Value::String(text) => {
            let last = words(key).pop().unwrap_or_default();
            let technical = DATE.is_match(text) || TECHNICAL.contains(last.as_str());
            out.push(Leaf {
                path: path.to_owned(),
                value: text.clone(),
                decisive,
                technical,
            });
        }
        Value::Number(number) => push_plain(path, js_number(number), decisive, key, out),
        Value::Bool(flag) => push_plain(path, flag.to_string(), decisive, key, out),
        Value::Array(items) => {
            for (index, item) in items.iter().enumerate() {
                let name = index.to_string();
                let child_path = if path.is_empty() {
                    name.clone()
                } else {
                    format!("{path}.{name}")
                };
                leaves(item, &child_path, decisive, key, out);
            }
        }
        Value::Object(map) => {
            for (name, item) in map {
                let child_path = if path.is_empty() {
                    name.clone()
                } else {
                    format!("{path}.{name}")
                };
                let child_decisive = decisive
                    || words(name)
                        .iter()
                        .any(|word| DECISIVE.contains(word.as_str()));
                let child_key = if is_digits(name) { key } else { name };
                leaves(item, &child_path, child_decisive, child_key, out);
            }
        }
    }
}
