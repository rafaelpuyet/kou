//! Turns a designer answer into a self-contained approval card that can only show.

mod fields;
mod markup;

use std::collections::HashSet;
use std::sync::LazyLock;

use kou_protocol::ApprovalCard;
use regex::{Captures, Regex};
use serde_json::Value;
use url::Url;

use self::fields::leaves;
use self::markup::{Card, SPLIT, TAG, attributes, image_source, is_known_tag, plain, rows};
use super::kit::APPROVAL_KIT_CSS;
use crate::view::text::{escape_html, js_trim, utf16_len};

pub type ApprovalDesign = ApprovalCard;

static ROOT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)^<div class="k"((?:\s+data-[a-z]+="[^"<>]*")+)\s*>"#).expect("root regex")
});
static FENCE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^```[A-Za-z0-9_]*\s*|\s*```$").expect("fence regex"));
static HTTPS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^https://").expect("https regex"));

const LABEL_CHARS: usize = 90;

/// Turns the designer's answer into a card that can only show: known tags, no style, no script
/// and no address that did not come in the call. Values are put in by code, so the design cannot
/// alter what will run. `None` when it cannot be trusted to show what the person is deciding on.
pub fn approval_design(answer: &str, args: &Value) -> Option<ApprovalCard> {
    let fenced = FENCE.replace_all(js_trim(answer), "");
    let source = js_trim(&fenced).to_owned();
    let mut data = Vec::new();
    leaves(args, "", false, "", &mut data);
    let root = ROOT.captures(&source)?;
    if !source.ends_with("</div>") {
        return None;
    }
    let root_full = root.get(0)?.as_str();
    let texts = attributes(root.get(1).map_or("", |matched| matched.as_str()));
    let label = |name: &str| plain(texts.get(name).map_or("", String::as_str));
    let go = label("data-go");
    let ok = label("data-ok");
    let no = label("data-no");
    let all = label("data-all");
    if [&go, &ok, &no]
        .iter()
        .any(|text| text.is_empty() || utf16_len(text) > LABEL_CHARS || text.contains("{{"))
    {
        return None;
    }

    let images: HashSet<String> = data
        .iter()
        .filter(|leaf| HTTPS.is_match(&leaf.value) && Url::parse(&leaf.value).is_ok())
        .map(|leaf| leaf.value.clone())
        .collect();
    let mut card = Card {
        data,
        placed: HashSet::new(),
        pictured: HashSet::new(),
        sound: true,
        all,
    };
    let inner = &source[root_full.len()..source.len() - "</div>".len()];
    let mut open: Vec<String> = Vec::new();
    let markup = TAG
        .replace_all(inner, |captures: &Captures<'_>| -> String {
            let slash = captures.get(1).map_or("", |matched| matched.as_str());
            let name = captures.get(2).map_or("", |matched| matched.as_str());
            let rest = captures.get(3).map_or("", |matched| matched.as_str());
            let tag = name.to_lowercase();
            if !is_known_tag(&tag) {
                card.sound = false;
            }
            if !slash.is_empty() {
                if open.pop().as_deref() != Some(tag.as_str()) {
                    card.sound = false;
                }
                return format!("</{tag}>");
            }
            if tag != "img" && tag != "br" {
                open.push(tag.clone());
            }
            let given = attributes(rest);
            let mut kept: Vec<(&str, Option<String>)> = vec![
                ("class", given.get("class").cloned()),
                ("alt", given.get("alt").cloned()),
            ];
            if tag == "img" {
                let raw_src = given.get("src").cloned().unwrap_or_default();
                let src = image_source(&raw_src, &card).replace("&amp;", "&");
                if !images.contains(&src) {
                    return String::new();
                }
                for (index, leaf) in card.data.iter().enumerate() {
                    if leaf.value == src {
                        card.pictured.insert(index);
                    }
                }
                kept.push(("src", Some(escape_html(&src))));
            }
            let attrs: String = kept
                .iter()
                .filter_map(|(key, value)| match value {
                    Some(text) if !text.is_empty() => Some(format!(" {key}=\"{text}\"")),
                    _ => None,
                })
                .collect();
            format!("<{tag}{attrs}>")
        })
        .into_owned();
    if !card.sound || !open.is_empty() || TAG.replace_all(&markup, "").contains('<') {
        return None;
    }

    let mut fold: Option<String> = None;
    let mut filled = String::new();
    let mut cursor = 0;
    for matched in SPLIT.find_iter(&markup) {
        filled.push_str(&card.fill_text(&markup[cursor..matched.start()], fold.as_deref()));
        let part = matched.as_str();
        if part.starts_with("<details") {
            if fold.is_some() {
                card.sound = false;
            }
            fold = Some(plain(part));
        } else if part == "</details>" {
            fold = None;
        }
        if part.contains("{{") {
            card.sound = false;
        }
        filled.push_str(part);
        cursor = matched.end();
    }
    filled.push_str(&card.fill_text(&markup[cursor..], fold.as_deref()));
    if !card.sound {
        return None;
    }

    let hidden: Vec<usize> = (0..card.data.len())
        .filter(|index| !card.placed.contains(index))
        .collect();
    if hidden
        .iter()
        .any(|&index| card.data[index].decisive && !card.pictured.contains(&index))
    {
        return None;
    }
    let told: Vec<usize> = hidden
        .iter()
        .copied()
        .filter(|&index| !card.data[index].technical || card.pictured.contains(&index))
        .collect();
    let rest = rows(
        &card.data,
        if card.placed.is_empty() && told.is_empty() {
            &hidden
        } else {
            &told
        },
    );
    Some(ApprovalCard {
        html: format!("<style>{APPROVAL_KIT_CSS}</style><div class=\"k\">{filled}{rest}</div>"),
        go,
        ok,
        no,
    })
}
