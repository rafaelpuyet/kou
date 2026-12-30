//! Reads the amounts a shop's page shows, in the currencies the product supports.
use std::collections::BTreeSet;
use std::sync::LazyLock;

use regex::Regex;

static SIGN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:[A-Z]{1,2})?\p{Sc}").expect("sign regex"));
static SYMBOL_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\p{Sc}$").expect("symbol"));
static LOOSE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?|\d+[.,]\d{2}").expect("loose regex")
});

const ZERO_DECIMAL: &[&str] = &[
    "BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW", "PYG", "RWF", "UGX", "UYI", "VND",
    "VUV", "XAF", "XOF", "XPF",
];

const CURRENCIES: &[&str] = &[
    "AED", "AFN", "ALL", "AMD", "ANG", "AOA", "ARS", "AUD", "AWG", "AZN", "BAM", "BBD", "BDT",
    "BGN", "BHD", "BIF", "BMD", "BND", "BOB", "BOV", "BRL", "BSD", "BTN", "BWP", "BYN", "BZD",
    "CAD", "CDF", "CHE", "CHF", "CHW", "CLF", "CLP", "CNY", "COP", "COU", "CRC", "CUP", "CVE",
    "CZK", "DJF", "DKK", "DOP", "DZD", "EGP", "ERN", "ETB", "EUR", "FJD", "FKP", "GBP", "GEL",
    "GHS", "GIP", "GMD", "GNF", "GTQ", "GYD", "HKD", "HNL", "HTG", "HUF", "IDR", "ILS", "INR",
    "IQD", "IRR", "ISK", "JMD", "JOD", "JPY", "KES", "KGS", "KHR", "KMF", "KPW", "KRW", "KWD",
    "KYD", "KZT", "LAK", "LBP", "LKR", "LRD", "LSL", "LYD", "MAD", "MDL", "MGA", "MKD", "MMK",
    "MNT", "MOP", "MRU", "MUR", "MVR", "MWK", "MXN", "MXV", "MYR", "MZN", "NAD", "NGN", "NIO",
    "NOK", "NPR", "NZD", "OMR", "PAB", "PEN", "PGK", "PHP", "PKR", "PLN", "PYG", "QAR", "RON",
    "RSD", "RUB", "RWF", "SAR", "SBD", "SCR", "SDG", "SEK", "SGD", "SHP", "SLE", "SLL", "SOS",
    "SRD", "SSP", "STN", "SVC", "SYP", "SZL", "THB", "TJS", "TMT", "TND", "TOP", "TRY", "TTD",
    "TWD", "TZS", "UAH", "UGX", "USD", "USN", "UYI", "UYU", "UZS", "VED", "VES", "VND", "VUV",
    "WST", "XAF", "XAG", "XAU", "XBA", "XBB", "XBC", "XBD", "XCD", "XCG", "XDR", "XOF", "XPD",
    "XPF", "XPT", "XSU", "XTS", "XUA", "XXX", "YER", "ZAR", "ZMW", "ZWG",
];

fn decimals_of(currency: &str) -> usize {
    if ZERO_DECIMAL.contains(&currency) {
        0
    } else {
        2
    }
}

fn symbol_of(currency: &str) -> Option<&'static str> {
    Some(match currency {
        "USD" | "CAD" | "AUD" | "NZD" | "MXN" | "ARS" | "CLP" | "COP" | "SGD" | "HKD" => "$",
        "EUR" => "€",
        "GBP" => "£",
        "JPY" | "CNY" => "¥",
        "BRL" => "R$",
        "INR" => "₹",
        "KRW" => "₩",
        "RUB" => "₽",
        "TRY" => "₺",
        "ILS" => "₪",
        "PHP" => "₱",
        "THB" => "฿",
        "VND" => "₫",
        "NGN" => "₦",
        "PLN" => "zł",
        _ => return None,
    })
}

fn narrow_of(currency: &str) -> Option<&'static str> {
    match currency {
        "USD" | "CAD" | "AUD" | "NZD" | "MXN" | "ARS" | "CLP" | "COP" | "SGD" | "HKD" => Some("$"),
        other => symbol_of(other),
    }
}

fn is_currency_symbol(ch: char) -> bool {
    let mut buffer = [0u8; 4];
    SYMBOL_RE.is_match(ch.encode_utf8(&mut buffer))
}

fn amount_of(raw: &str, decimals: usize) -> f64 {
    let text: String = raw
        .chars()
        .filter(|ch| !matches!(ch, '\'' | '’') && !ch.is_whitespace())
        .collect();
    let last = text.rfind(['.', ',']);
    let (whole, cents) = match last {
        Some(index)
            if text[index + 1..].len() <= 2
                && !text[index + 1..].is_empty()
                && text[index + 1..].bytes().all(|byte| byte.is_ascii_digit()) =>
        {
            (&text[..index], &text[index + 1..])
        }
        _ => (text.as_str(), ""),
    };
    if !cents.is_empty() && decimals == 0 {
        return f64::INFINITY;
    }
    let digits: String = whole
        .chars()
        .filter(|ch| !matches!(ch, '.' | ','))
        .collect();
    let digits = if digits.is_empty() {
        "0"
    } else {
        digits.as_str()
    };
    let cents = if cents.is_empty() { "0" } else { cents };
    format!("{digits}.{cents}").parse().unwrap_or(f64::INFINITY)
}

fn has_other_currency(text: &str, currency: &str) -> bool {
    let mut run = String::new();
    for ch in text.chars().chain(std::iter::once(' ')) {
        if ch.is_ascii_uppercase() {
            run.push(ch);
            continue;
        }
        if run.len() == 3 && run != currency && CURRENCIES.contains(&run.as_str()) {
            return true;
        }
        run.clear();
    }
    false
}

fn marked(text: &str, chars: &[char], start: usize, end: usize, currency: &str) -> bool {
    let mut before = start;
    while before > 0 && chars[before - 1].is_whitespace() {
        before -= 1;
    }
    if before > 0 && is_currency_symbol(chars[before - 1]) {
        return true;
    }
    let prefix: String = chars[..before].iter().collect();
    if prefix.ends_with(currency) {
        return true;
    }
    let mut after = end;
    while after < chars.len() && chars[after].is_whitespace() {
        after += 1;
    }
    if after < chars.len() && is_currency_symbol(chars[after]) {
        return true;
    }
    let suffix: String = chars[after..].iter().collect();
    let _ = text;
    suffix.starts_with(currency)
}

fn tokenize(chars: &[char]) -> Vec<(usize, usize)> {
    let mut tokens = Vec::new();
    let mut index = 0;
    while index < chars.len() {
        if !chars[index].is_ascii_digit() {
            index += 1;
            continue;
        }
        let start = index;
        let mut end = start + 1;
        while end < chars.len() {
            let ch = chars[end];
            if ch.is_ascii_digit() || matches!(ch, '.' | ',' | '\'' | '’' | '\u{a0}' | '\u{202f}')
            {
                end += 1;
                continue;
            }
            if ch == ' '
                && end + 4 <= chars.len()
                && chars[end + 1..end + 4].iter().all(|c| c.is_ascii_digit())
                && (end + 4 == chars.len() || !chars[end + 4].is_ascii_digit())
            {
                end += 1;
                continue;
            }
            break;
        }
        while end > start + 1 && !chars[end - 1].is_ascii_digit() {
            end -= 1;
        }
        tokens.push((start, end));
        index = end;
    }
    tokens
}

/// The largest amount of money on the page, or null when the page does not show `amount` or
/// speaks of another currency. A sign that several currencies share, such as $, is taken for
/// the one the person set.
pub fn largest_shown(text: &str, amount: f64, currency: &str) -> Option<f64> {
    if has_other_currency(text, currency) {
        return None;
    }
    let signs: BTreeSet<String> = SIGN_RE
        .find_iter(text)
        .map(|found| found.as_str().to_owned())
        .collect();
    let symbol = symbol_of(currency)
        .map(str::to_owned)
        .unwrap_or_else(|| currency.to_owned());
    let prefix = format!("{}$", &currency[..currency.len().min(2)]);
    let narrow = narrow_of(currency)
        .map(str::to_owned)
        .unwrap_or_else(|| symbol.clone());
    let own: BTreeSet<String> = [symbol, prefix, narrow].into_iter().collect();
    if signs.len() > 1 || signs.iter().any(|sign| !own.contains(sign)) {
        return None;
    }
    let chars: Vec<char> = text.chars().collect();
    let decimals = decimals_of(currency);
    let mut all = Vec::new();
    for (start, end) in tokenize(&chars) {
        if marked(text, &chars, start, end, currency) {
            let raw: String = chars[start..end].iter().collect();
            all.push(amount_of(&raw, decimals));
        }
    }
    for found in LOOSE_RE.find_iter(text) {
        let prev = text[..found.start()].chars().next_back();
        if prev.is_some_and(|ch| ch.is_ascii_digit() || matches!(ch, '.' | ',')) {
            continue;
        }
        let mut rest = text[found.end()..].chars();
        let next = rest.next();
        let next2 = rest.next();
        if next.is_some_and(|ch| ch.is_ascii_digit() || ch == '-') {
            continue;
        }
        if next.is_some_and(|ch| matches!(ch, '.' | ','))
            && next2.is_some_and(|ch| ch.is_ascii_digit())
        {
            continue;
        }
        all.push(amount_of(found.as_str(), 2));
    }
    if all.iter().any(|value| !value.is_finite()) || !all.contains(&amount) {
        return None;
    }
    all.into_iter().reduce(f64::max)
}
