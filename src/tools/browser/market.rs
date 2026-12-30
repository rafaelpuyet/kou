use std::collections::HashMap;

use regex::Regex;
use serde::{Deserialize, Serialize};

/// Where search results come from. A missing part is not sent, so the engine decides.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Market {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct SystemInfo {
    pub locale: String,
    pub time_zone: String,
}

fn two_letters(value: &str) -> bool {
    value.len() == 2 && value.bytes().all(|byte| byte.is_ascii_alphabetic())
}

/// Default language spoken in each country/region code.
fn language_of(region: &str) -> Option<String> {
    let language = match region {
        "ar" | "bo" | "cl" | "co" | "cr" | "cu" | "do" | "ec" | "es" | "gt" | "hn" | "mx"
        | "ni" | "pa" | "pe" | "pr" | "py" | "sv" | "us" | "uy" | "ve" => "es",
        "br" | "pt" => "pt",
        "de" | "at" | "ch" => "de",
        "fr" | "be" | "lu" | "mc" => "fr",
        "it" => "it",
        "gb" | "au" | "nz" | "ca" | "ie" | "in" | "za" => "en",
        "nl" => "nl",
        "pl" => "pl",
        "ru" => "ru",
        "jp" => "ja",
        "cn" | "tw" | "hk" => "zh",
        "kr" => "ko",
        "tr" => "tr",
        "se" => "sv",
        "no" => "no",
        "dk" => "da",
        "fi" => "fi",
        "gr" => "el",
        "il" => "he",
        "sa" | "ae" | "eg" => "ar",
        "id" => "id",
        "th" => "th",
        "vi" | "vn" => "vi",
        _ => return None,
    };
    Some(language.to_owned())
}

/// `KOU_SEARCH_MARKET`, country first: `CL`, `cl-CL` and `cl-es` are all Chile in Spanish.
pub fn parse_market(value: &str) -> Option<Market> {
    let lower = value.trim().to_lowercase();
    let mut parts = lower.split('-');
    let region = parts.next().unwrap_or("");
    let language = parts.next().unwrap_or("");
    if !two_letters(region) {
        return None;
    }
    let spoken = if two_letters(language) && language != region {
        Some(language.to_owned())
    } else {
        language_of(region)
    };
    Some(Market {
        region: Some(region.to_owned()),
        language: spoken,
    })
}

fn region_of_time_zone(zone: &str) -> Option<String> {
    let region = match zone {
        "America/Santiago" => "cl",
        "America/Bogota" => "co",
        "Europe/Berlin" => "de",
        "Europe/Madrid" => "es",
        "America/Mexico_City" => "mx",
        "America/Argentina/Buenos_Aires" => "ar",
        "America/Lima" => "pe",
        "America/Caracas" => "ve",
        "America/Montevideo" => "uy",
        "America/Asuncion" => "py",
        "America/La_Paz" => "bo",
        "America/Panama" => "pa",
        "America/Guayaquil" => "ec",
        "America/Sao_Paulo" => "br",
        "America/New_York" | "America/Chicago" | "America/Los_Angeles" => "us",
        "Europe/London" => "gb",
        "Europe/Paris" => "fr",
        "Europe/Rome" => "it",
        "Asia/Tokyo" => "jp",
        "Asia/Shanghai" => "cn",
        _ => return None,
    };
    Some(region.to_owned())
}

fn parse_locale(locale: &str) -> Option<(Option<String>, Option<String>)> {
    let trimmed = locale.trim();
    if trimmed.is_empty() {
        return None;
    }
    let normalized = trimmed.replace('_', "-");
    let mut parts = normalized.split('-');
    let language = parts.next()?.to_lowercase();
    if language.is_empty() || !language.bytes().all(|b| b.is_ascii_alphabetic()) {
        return None;
    }
    let region = parts
        .find(|part| two_letters(part))
        .map(|part| part.to_lowercase());
    Some((Some(language), region))
}

/// The person's own market: the country they are in, from the time zone, and the locale's when the
/// zone names none. The language is always the locale's: Spanish from Spain is common in Chile.
pub fn system_market(system: SystemInfo, env: &HashMap<String, String>, platform: &str) -> Market {
    let generic_locale = Regex::new(r"(?i)posix").expect("posix regex");
    let unset_locale = Regex::new(r"(?i)^(?:c|posix)?(?:\.|$)").expect("locale regex");
    let raw_locale_env = env
        .get("LC_ALL")
        .filter(|value| !value.is_empty())
        .or_else(|| env.get("LC_MESSAGES").filter(|value| !value.is_empty()))
        .or_else(|| env.get("LANG").filter(|value| !value.is_empty()))
        .cloned()
        .unwrap_or_default();
    let generic = generic_locale.is_match(&system.locale)
        || (platform != "win32" && unset_locale.is_match(&raw_locale_env));
    let locale = if generic {
        None
    } else {
        parse_locale(&system.locale)
    };
    let locale_region = locale
        .as_ref()
        .and_then(|(_, region)| region.clone())
        .filter(|region| two_letters(region));
    let region = region_of_time_zone(&system.time_zone).or(locale_region);
    let language = locale
        .and_then(|(language, _)| language)
        .or_else(|| region.as_deref().and_then(language_of));
    Market { language, region }
}

fn env_map() -> HashMap<String, String> {
    std::env::vars().collect()
}

fn system_info() -> SystemInfo {
    let env = env_map();
    let locale = env
        .get("LC_ALL")
        .or_else(|| env.get("LC_MESSAGES"))
        .or_else(|| env.get("LANG"))
        .filter(|value| !value.is_empty())
        .cloned()
        .unwrap_or_else(|| "en-US".to_owned());
    let time_zone = env.get("TZ").cloned().unwrap_or_default();
    SystemInfo { locale, time_zone }
}

pub fn search_market() -> Market {
    let configured = std::env::var("KOU_SEARCH_MARKET").unwrap_or_default();
    if let Some(market) = parse_market(&configured) {
        return market;
    }
    let platform = if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    };
    system_market(system_info(), &env_map(), platform)
}
