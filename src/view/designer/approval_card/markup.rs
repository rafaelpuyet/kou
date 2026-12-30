use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use regex::{Captures, Regex};

use super::fields::Leaf;
use crate::view::text::{
    escape_html, js_last_index_of_char, js_trim, js_trim_start, utf16_len, utf16_slice,
};

static TAGS: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    "div span p h4 h5 b em small i ul li img br details summary"
        .split_whitespace()
        .collect()
});
pub(super) static TAG: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)<(/?)([a-z][a-z0-9]*)((?:\s+[a-z-]+(?:="[^"<>]*")?)*)\s*/?>"#)
        .expect("tag regex")
});
static ATTRIBUTE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)([a-z-]+)(?:="([^"<>]*)")?"#).expect("attribute regex"));
static ENTITY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"&(?:lt|gt|quot|#39|nbsp|amp);").expect("entity regex"));
static PLACEHOLDER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\{\{\s*([^{}]+?)\s*\}\}").expect("placeholder regex"));
static IMG_SRC: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\{\{\s*([^{}]+?)\s*\}\}$").expect("image source regex"));
pub(super) static SPLIT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(<details[^>]*><summary>[^<]*</summary>|<[^>]*>)").expect("markup split regex")
});
static SPACES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s+").expect("space regex"));
static PATH_SEPARATOR: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[._]").expect("path separator regex"));

const LIST_TO_FOLD: usize = 4;
const FOLD_CHARS: usize = 700;
const FOLD_AT: usize = 420;

pub(super) fn is_known_tag(tag: &str) -> bool {
    TAGS.contains(tag)
}

pub(super) fn plain(html: &str) -> String {
    let stripped = TAG.replace_all(html, " ");
    let decoded = ENTITY.replace_all(&stripped, |captures: &Captures<'_>| {
        match captures.get(0).map_or("", |matched| matched.as_str()) {
            "&lt;" => "<",
            "&gt;" => ">",
            "&quot;" => "\"",
            "&#39;" => "'",
            "&nbsp;" => " ",
            "&amp;" => "&",
            other => other,
        }
        .to_owned()
    });
    let collapsed = SPACES.replace_all(&decoded, " ");
    js_trim(&collapsed).to_owned()
}

pub(super) fn attributes(source: &str) -> HashMap<String, String> {
    ATTRIBUTE
        .captures_iter(source)
        .map(|captures| {
            let key = captures
                .get(1)
                .map_or("", |matched| matched.as_str())
                .to_lowercase();
            let value = captures
                .get(2)
                .map_or("", |matched| matched.as_str())
                .to_owned();
            (key, value)
        })
        .collect()
}

fn has_word(text: &str, needle: &str) -> bool {
    let bytes = text.as_bytes();
    let needle = needle.as_bytes();
    if needle.is_empty() || bytes.len() < needle.len() {
        return false;
    }
    let is_word = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'_';
    (0..=bytes.len() - needle.len()).any(|start| {
        &bytes[start..start + needle.len()] == needle
            && (start == 0 || !is_word(bytes[start - 1]))
            && (start + needle.len() == bytes.len() || !is_word(bytes[start + needle.len()]))
    })
}

pub(super) struct Card {
    pub(super) data: Vec<Leaf>,
    pub(super) placed: HashSet<usize>,
    /// Used as a picture, which does not show the address itself.
    pub(super) pictured: HashSet<usize>,
    pub(super) sound: bool,
    pub(super) all: String,
}

impl Card {
    fn named(&self, path: &str) -> Vec<usize> {
        let exact: Vec<usize> = self
            .data
            .iter()
            .enumerate()
            .filter(|(_, leaf)| leaf.path == path)
            .map(|(index, _)| index)
            .collect();
        if !exact.is_empty() {
            return exact;
        }
        let prefix = format!("{path}.");
        self.data
            .iter()
            .enumerate()
            .filter(|(_, leaf)| leaf.path.starts_with(&prefix))
            .map(|(index, _)| index)
            .collect()
    }

    pub(super) fn value_at(&mut self, path: &str) -> String {
        let indices = self.named(path);
        let mut values = Vec::with_capacity(indices.len());
        for index in indices {
            self.placed.insert(index);
            values.push(self.data[index].value.clone());
        }
        values.join(", ")
    }

    fn text(&self, value: &str, folded: bool) -> String {
        if folded || utf16_len(value) <= FOLD_CHARS {
            return escape_html(value);
        }
        let newline = js_last_index_of_char(value, '\n', FOLD_AT);
        let space = js_last_index_of_char(value, ' ', FOLD_AT);
        let cut = newline.max(space);
        if cut <= 0 {
            return escape_html(value);
        }
        let cut = cut as usize;
        let label = if self.all.is_empty() {
            "…"
        } else {
            self.all.as_str()
        };
        format!(
            "{}<details><summary>{}</summary>{}</details>",
            escape_html(utf16_slice(value, 0, cut)),
            escape_html(label),
            escape_html(js_trim_start(utf16_slice(value, cut, usize::MAX)))
        )
    }

    pub(super) fn fill_text(&mut self, part: &str, fold: Option<&str>) -> String {
        PLACEHOLDER
            .replace_all(part, |captures: &Captures<'_>| {
                let path = captures.get(1).map_or("", |matched| matched.as_str());
                let found = self.named(path);
                if found.is_empty() {
                    self.sound = false;
                }
                let decides = found.iter().any(|&index| self.data[index].decisive);
                if decides
                    && let Some(heading) = fold
                    && (found.len() < LIST_TO_FOLD || !has_word(heading, &found.len().to_string()))
                {
                    self.sound = false;
                }
                let value = self.value_at(path);
                self.text(&value, decides || fold.is_some())
            })
            .into_owned()
    }
}

pub(super) fn rows(data: &[Leaf], indices: &[usize]) -> String {
    if indices.is_empty() {
        return String::new();
    }
    let mut out = String::from("<div class=\"rows\">");
    for &index in indices {
        let leaf = &data[index];
        let label = PATH_SEPARATOR.replace_all(&leaf.path, " ");
        out.push_str(&format!(
            "<div><small>{}</small>{}</div>",
            escape_html(&label),
            escape_html(&leaf.value)
        ));
    }
    out.push_str("</div>");
    out
}

pub(super) fn image_source(raw_src: &str, card: &Card) -> String {
    match IMG_SRC.captures(raw_src) {
        Some(captures) => {
            let path = captures.get(1).map_or("", |matched| matched.as_str());
            let values: Vec<String> = card
                .named(path)
                .into_iter()
                .map(|index| card.data[index].value.clone())
                .collect();
            values.join(", ")
        }
        None => raw_src.to_owned(),
    }
}
