//! Site icons: fetched from public addresses without cookies, sealed and kept with the vault.
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex, OnceLock};
use std::time::Duration;

use base64::Engine;
use regex::Regex;
use url::Url;

use super::atomic::write_private_atomic;
use super::crypto::{EncryptedField, open_raw, seal_raw};
use super::paths::icons_file;
use super::state::unlocked_key;
use super::validate::extract_base_domain;

const TIMEOUT_MS: u64 = 4_000;
const MAX_BYTES: usize = 60_000;
const PAGE_BYTES: usize = 2_000_000;
const REDIRECTS: usize = 2;
const ICONS_AAD: &str = "vault:icons";

static LINK_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)<link\b[^<>]{0,2000}>").expect("link regex"));
static REL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))"#).expect("rel regex")
});
static HREF_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))"#).expect("href regex")
});
static SEEN: OnceLock<Mutex<HashMap<PathBuf, HashMap<String, String>>>> = OnceLock::new();
static ICON_IO: OnceLock<Mutex<()>> = OnceLock::new();

fn seen() -> &'static Mutex<HashMap<PathBuf, HashMap<String, String>>> {
    SEEN.get_or_init(|| Mutex::new(HashMap::new()))
}

fn icon_io() -> &'static Mutex<()> {
    ICON_IO.get_or_init(|| Mutex::new(()))
}

fn is_public(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(ip) => {
            let octets = ip.octets();
            let a = octets[0];
            let b = octets[1];
            let c = octets[2];
            !(a == 0
                || a == 10
                || (a == 100 && (64..=127).contains(&b))
                || a == 127
                || (a == 169 && b == 254)
                || (a == 172 && (16..=31).contains(&b))
                || (a == 192 && b == 0 && c == 0)
                || (a == 192 && b == 168)
                || (a == 198 && (18..=19).contains(&b))
                || a >= 224)
        }
        IpAddr::V6(ip) => {
            let segments = ip.segments();
            let first = segments[0];
            (0x2000..=0x3fff).contains(&first)
                && !(first == 0x2001 && segments[1] == 0x0db8)
                && first != 0x2002
        }
    }
}

fn image_type(content_type: &str) -> bool {
    matches!(
        content_type,
        "image/png"
            | "image/jpeg"
            | "image/webp"
            | "image/gif"
            | "image/avif"
            | "image/svg+xml"
            | "image/x-icon"
            | "image/vnd.microsoft.icon"
    )
}

struct Fetched {
    content_type: String,
    body: Vec<u8>,
    url: Url,
}

async fn public_address(host: &str, port: u16) -> Option<SocketAddr> {
    let mut resolved = tokio::net::lookup_host((host, port)).await.ok()?;
    let first = resolved.next()?;
    let rest: Vec<SocketAddr> = resolved.collect();
    if !is_public(first.ip()) || rest.iter().any(|address| !is_public(address.ip())) {
        return None;
    }
    Some(first)
}

async fn request(url: &Url, own: bool, accept: &str) -> Option<reqwest::Response> {
    let host = url.host_str()?.to_owned();
    let port = url.port_or_known_default().unwrap_or(443);
    let mut builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_millis(TIMEOUT_MS))
        .no_proxy();
    if !own {
        let address = public_address(&host, port).await?;
        builder = builder.resolve(&host, address);
    }
    let client = builder.build().ok()?;
    let response = client
        .get(url.clone())
        .header("accept", accept)
        .header("user-agent", "Mozilla/5.0")
        .send()
        .await
        .ok()?;
    Some(response)
}

/// What a public address answers, asked without the person's cookies; None when it is of
/// another type or too big. `site` is the open page's own, which may be on this machine.
async fn read(address: &str, site: &str, html: bool, max: usize) -> Option<Fetched> {
    let mut url = Url::parse(address).ok()?;
    for _hop in 0..=REDIRECTS {
        let own = extract_base_domain(url.as_str()) == site;
        let host = url.host_str()?.trim_matches(['[', ']']).to_owned();
        let is_ip = host.parse::<IpAddr>().is_ok();
        if !own {
            if url.scheme() != "https" || is_ip {
                return None;
            }
        } else if !matches!(url.scheme(), "http" | "https") {
            return None;
        }
        let accept = if html {
            "text/html"
        } else {
            "image/*,text/html;q=0.9"
        };
        let response = request(&url, own, accept).await?;
        let status = response.status().as_u16();
        if (300..400).contains(&status)
            && let Some(location) = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok())
        {
            url = url.join(location).ok()?;
            continue;
        }
        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("")
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let allowed = if html {
            content_type == "text/html"
        } else {
            image_type(&content_type)
        };
        if status != 200 || !allowed {
            return None;
        }
        if let Some(length) = response.content_length()
            && length > max as u64
        {
            return None;
        }
        let body = response.bytes().await.ok()?.to_vec();
        if body.is_empty() || body.len() > max {
            return None;
        }
        return Some(Fetched {
            content_type,
            body,
            url,
        });
    }
    None
}

/// A small picture as a data URI.
pub async fn picture_of(address: &str, site: &str) -> Option<String> {
    if address.to_ascii_lowercase().starts_with("data:image/") {
        return (address.len() <= (MAX_BYTES as f64 * 1.4) as usize).then(|| address.to_owned());
    }
    let found = tokio::time::timeout(
        Duration::from_millis(TIMEOUT_MS),
        read(address, site, false, MAX_BYTES),
    )
    .await
    .ok()
    .flatten()?;
    let encoded = base64::engine::general_purpose::STANDARD.encode(&found.body);
    Some(format!("data:{};base64,{encoded}", found.content_type))
}

fn read_saved_icons(data_dir: &Path, key: &[u8; 32]) -> HashMap<String, String> {
    let Ok(raw) = std::fs::read_to_string(icons_file(data_dir)) else {
        return HashMap::new();
    };
    let Ok(field) = serde_json::from_str::<EncryptedField>(&raw) else {
        return HashMap::new();
    };
    let Ok(plain) = open_raw(key, &field, Some(ICONS_AAD)) else {
        return HashMap::new();
    };
    serde_json::from_str::<HashMap<String, String>>(&plain).unwrap_or_default()
}

fn saved_icons(data_dir: &Path) -> HashMap<String, String> {
    let Some(key) = unlocked_key(data_dir) else {
        return HashMap::new();
    };
    read_saved_icons(data_dir, &key)
}

fn seen_in(data_dir: &Path) -> HashMap<String, String> {
    let mut map = seen()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    map.entry(data_dir.to_path_buf()).or_default().clone()
}

/// Without `logo` the site is forgotten.
pub fn keep_icon(data_dir: &Path, site: &str, logo: Option<&str>) {
    {
        let mut map = seen()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let icons = map.entry(data_dir.to_path_buf()).or_default();
        match logo {
            Some(logo) => {
                icons.insert(site.to_owned(), logo.to_owned());
            }
            None => {
                icons.remove(site);
            }
        }
    }
    let Some(key) = unlocked_key(data_dir) else {
        return;
    };
    let _guard = icon_io()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut saved = read_saved_icons(data_dir, &key);
    match logo {
        Some(logo) => {
            saved.insert(site.to_owned(), logo.to_owned());
        }
        None => {
            saved.remove(site);
        }
    }
    let plain = serde_json::to_string(&saved).unwrap_or_else(|_| "{}".to_owned());
    let sealed = seal_raw(&key, &plain, Some(ICONS_AAD));
    let json = serde_json::to_string(&sealed).unwrap_or_default();
    if let Err(error) = write_private_atomic(&icons_file(data_dir), &json) {
        crate::log_warn!("[vault] site icon not saved: {error}");
    }
}

fn attribute(regex: &Regex, tag: &str) -> String {
    regex
        .captures(tag)
        .and_then(|captures| {
            captures
                .get(1)
                .or_else(|| captures.get(2))
                .or_else(|| captures.get(3))
        })
        .map(|found| found.as_str().to_owned())
        .unwrap_or_default()
}

async fn icon_from(home: &str, site: &str) -> Option<String> {
    let page = tokio::time::timeout(
        Duration::from_millis(TIMEOUT_MS),
        read(home, site, true, PAGE_BYTES),
    )
    .await
    .ok()
    .flatten();
    let base = page
        .as_ref()
        .map(|page| page.url.clone())
        .or_else(|| Url::parse(home).ok())?;
    let body = page.map(|page| String::from_utf8_lossy(&page.body).into_owned())?;
    let mut declared: Vec<(String, String)> = LINK_RE
        .find_iter(&body)
        .filter_map(|found| {
            let tag = found.as_str();
            let rel = attribute(&REL_RE, tag).to_ascii_lowercase();
            let href = attribute(&HREF_RE, tag).replace("&amp;", "&");
            if href.is_empty() {
                return None;
            }
            let matches = rel
                .split_whitespace()
                .any(|part| part == "icon" || part == "apple-touch-icon");
            matches.then_some((rel, href))
        })
        .collect();
    declared.sort_by_key(|(rel, _)| std::cmp::Reverse(rel.starts_with("apple")));
    let mut candidates: Vec<String> = declared.into_iter().take(2).map(|(_, href)| href).collect();
    candidates.push("/favicon.ico".to_owned());
    for href in candidates {
        let Ok(url) = base.join(&href) else {
            continue;
        };
        if let Some(found) = picture_of(url.as_str(), site).await {
            return Some(found);
        }
    }
    None
}

/// The icon a site declares on its first page, or the one every browser looks for.
pub async fn site_icon(data_dir: &Path, site: &str) -> Option<String> {
    let default_homes = [format!("https://{site}/"), format!("https://www.{site}/")];
    site_icon_with_homes(data_dir, site, &default_homes).await
}

pub async fn site_icon_with_homes(data_dir: &Path, site: &str, homes: &[String]) -> Option<String> {
    let saved = saved_icons(data_dir).get(site).cloned();
    let mut found = seen_in(data_dir)
        .get(site)
        .cloned()
        .or_else(|| saved.clone());
    for home in homes {
        if found.is_some() {
            break;
        }
        found = icon_from(home, site).await;
    }
    if let Some(logo) = &found
        && Some(logo) != saved.as_ref()
    {
        keep_icon(data_dir, site, Some(logo));
    }
    found
}
