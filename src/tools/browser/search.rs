//! Search inside the browser: the engines are pages, not an API. Each adapter knows
//! where its results live, how its links are wrapped, and what a block looks like.
use std::sync::LazyLock;

use base64::Engine as _;
use regex::Regex;
use serde::{Deserialize, Serialize};
use url::Url;

use super::market::Market;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EngineId {
    Duckduckgo,
    Google,
    Bing,
}

impl EngineId {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "duckduckgo" => Some(Self::Duckduckgo),
            "google" => Some(Self::Google),
            "bing" => Some(Self::Bing),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SearchBlock {
    Captcha,
    Consent,
    Empty,
    Timeout,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SearchMode {
    Headless,
    Cdp,
}

#[derive(Debug, Clone, Serialize)]
pub struct SearchResult {
    pub title: String,
    pub url: Option<String>,
    pub host: String,
    pub snippet: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub redirect: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SearchAttempt {
    pub engine: EngineId,
    pub ms: u64,
    pub count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked: Option<SearchBlock>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SearchOutcome {
    pub engine: Option<EngineId>,
    pub query: String,
    pub results: Vec<SearchResult>,
    pub attempts: Vec<SearchAttempt>,
    pub tab: String,
}

#[derive(Debug, Clone, Default)]
pub struct SearchOptions {
    pub count: Option<usize>,
    pub engine: Option<EngineId>,
    pub order: Option<String>,
    pub market: Option<Market>,
    pub mode: Option<SearchMode>,
    pub timeout_ms: Option<u64>,
}

pub(super) struct EngineConfig {
    pub(super) item: &'static str,
    pub(super) anchor: &'static str,
    pub(super) title: &'static str,
    pub(super) snippet: &'static str,
    pub(super) cite: &'static str,
    pub(super) ad: &'static str,
}

const GOOGLE: EngineConfig = EngineConfig {
    item: "#search a:has(h3)",
    anchor: "",
    title: "h3",
    snippet: "",
    cite: "cite",
    ad: "#tads, [data-text-ad]",
};

const DUCKDUCKGO: EngineConfig = EngineConfig {
    item: "article[data-testid=result]",
    anchor: "a[data-testid=\"result-title-a\"]",
    title: "",
    snippet: "[data-result=\"snippet\"]",
    cite: "",
    ad: "[data-testid=\"ad\"]",
};

const BING: EngineConfig = EngineConfig {
    item: "li.b_algo",
    anchor: "h2 a",
    title: "h2",
    snippet: ".b_caption p",
    cite: "",
    ad: "",
};

pub(super) fn engine_config(engine: EngineId) -> &'static EngineConfig {
    match engine {
        EngineId::Google => &GOOGLE,
        EngineId::Duckduckgo => &DUCKDUCKGO,
        EngineId::Bing => &BING,
    }
}

fn encode_form(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        let ch = byte as char;
        if byte == b' ' {
            out.push('+');
        } else if ch.is_ascii_alphanumeric() || "*-._".contains(ch) {
            out.push(ch);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

pub fn search_url(engine: EngineId, query: &str, market: &Market) -> String {
    let mut params = vec![format!("q={}", encode_form(query))];
    match engine {
        EngineId::Google => {
            if let Some(language) = &market.language {
                params.push(format!("hl={}", encode_form(language)));
            }
            if let Some(region) = &market.region {
                params.push(format!("gl={}", encode_form(region)));
            }
            params.push("pws=0".to_owned());
            params.push("num=20".to_owned());
            format!("https://www.google.com/search?{}", params.join("&"))
        }
        EngineId::Duckduckgo => {
            if let (Some(language), Some(region)) = (&market.language, &market.region) {
                let region = if region == "gb" { "uk" } else { region };
                params.push(format!(
                    "kl={}-{}",
                    encode_form(region),
                    encode_form(language)
                ));
            }
            format!("https://duckduckgo.com/?{}", params.join("&"))
        }
        EngineId::Bing => {
            if let Some(region) = &market.region {
                params.push(format!("cc={}", encode_form(&region.to_uppercase())));
            }
            if let Some(language) = &market.language {
                params.push(format!("setlang={}", encode_form(language)));
            }
            format!("https://www.bing.com/search?{}", params.join("&"))
        }
    }
}

/// DuckDuckGo and Google first; the headless browser cannot use Google at all.
pub fn engine_order(mode: SearchMode, configured: &str) -> Vec<EngineId> {
    let mut chosen = Vec::new();
    for part in configured.split(',') {
        let normalized = part.trim().to_lowercase();
        if let Some(engine) = EngineId::parse(&normalized)
            && !chosen.contains(&engine)
        {
            chosen.push(engine);
        }
    }
    if !chosen.is_empty() {
        return chosen;
    }
    if mode == SearchMode::Cdp {
        vec![EngineId::Duckduckgo, EngineId::Google, EngineId::Bing]
    } else {
        vec![EngineId::Duckduckgo, EngineId::Bing, EngineId::Google]
    }
}

fn host_from_cite(cite: &str) -> String {
    static CITE_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)https?://([^/\s\u{203a}]+)").expect("cite regex"));
    CITE_RE
        .captures(cite)
        .and_then(|captures| captures.get(1))
        .map(|m| m.as_str().to_owned())
        .unwrap_or_default()
}

fn direct(href: &str) -> Option<(String, String)> {
    let url = Url::parse(href).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    let host = url.host_str()?.to_owned();
    Some((url.to_string(), host))
}

#[derive(Debug, Clone, Default)]
pub struct DecodedHref {
    pub url: Option<String>,
    pub host: String,
    pub redirect: Option<String>,
}

fn from_direct(pair: Option<(String, String)>) -> Option<DecodedHref> {
    pair.map(|(url, host)| DecodedHref {
        url: Some(url),
        host,
        redirect: None,
    })
}

fn query_param(url: &Url, key: &str) -> Option<String> {
    url.query_pairs()
        .find(|(name, _)| name == key)
        .map(|(_, value)| value.into_owned())
}

fn base64_url(value: &str) -> Option<String> {
    let normalized = value.replace('-', "+").replace('_', "/");
    let padding = (4 - normalized.len() % 4) % 4;
    let padded = format!("{normalized}{}", "=".repeat(padding));
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(padded.as_bytes())
        .ok()?;
    String::from_utf8(bytes).ok()
}

fn decode_uri_component(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            if index + 2 >= bytes.len() {
                return None;
            }
            let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).ok()?;
            let byte = u8::from_str_radix(hex, 16).ok()?;
            out.push(byte);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Turns an engine href into the destination, or into the token to navigate.
pub fn decode_result_href(engine: EngineId, href: &str, cite: &str) -> DecodedHref {
    if href.is_empty() {
        return DecodedHref::default();
    }
    match engine {
        EngineId::Google => {
            if let Ok(link) = Url::parse("https://www.google.com").and_then(|base| base.join(href))
            {
                let target = query_param(&link, "q").or_else(|| query_param(&link, "url"));
                if link.path() == "/url"
                    && let Some(target) = target
                    && let Some(resolved) = from_direct(direct(&target))
                {
                    return resolved;
                }
                if link.path() == "/goto" {
                    return DecodedHref {
                        url: None,
                        host: host_from_cite(cite),
                        redirect: Some(link.to_string()),
                    };
                }
            }
            from_direct(direct(href)).unwrap_or_else(|| DecodedHref {
                url: None,
                host: host_from_cite(cite),
                redirect: None,
            })
        }
        EngineId::Duckduckgo => {
            if let Ok(link) = Url::parse("https://duckduckgo.com").and_then(|base| base.join(href))
                && let Some(target) = query_param(&link, "uddg")
                && let Some(decoded) = decode_uri_component(&target)
                && let Some(resolved) = from_direct(direct(&decoded))
            {
                return resolved;
            }
            from_direct(direct(href)).unwrap_or_default()
        }
        EngineId::Bing => {
            if let Ok(link) = Url::parse("https://www.bing.com").and_then(|base| base.join(href))
                && let Some(token) = query_param(&link, "u")
                && token.starts_with("a1")
                && let Some(decoded) = base64_url(&token[2..])
                && let Some(resolved) = from_direct(direct(&decoded))
            {
                return resolved;
            }
            from_direct(direct(href)).unwrap_or_default()
        }
    }
}

/// A blocked engine often answers 200 with a punishment page: the URL and the text say it.
pub fn blocked_from(url: &str, text: &str, has_captcha: bool) -> Option<SearchBlock> {
    static URL_BLOCK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)/sorry(?:[/?]|$)|home-error|/418(?:[/?]|$)").expect("url block regex")
    });
    static TEXT_BLOCK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?i)unusual traffic|trafico inusual|bots use duckduckgo|complete the following challenge|verifying you are human|verify you are human",
        )
        .expect("text block regex")
    });
    static CONSENT_ONE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)before you continue|antes de continuar").expect("consent regex")
    });
    static CONSENT_TWO: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)accept|aceptar").expect("accept regex"));
    if has_captcha || URL_BLOCK.is_match(url) || TEXT_BLOCK.is_match(text) {
        return Some(SearchBlock::Captcha);
    }
    if CONSENT_ONE.is_match(text) && CONSENT_TWO.is_match(text) {
        return Some(SearchBlock::Consent);
    }
    None
}
