//! Credential field detection over a page snapshot. The page declares facts and Node-side
//! heuristics decide what is sensitive; a classifier may refine the verdict first, and the
//! heuristics stand in when it is unavailable or answers something unusable.
use std::collections::HashSet;
use std::sync::LazyLock;

use regex::Regex;

use super::classifier::{FieldClassifier, FillKind};
pub use super::detector_types::{
    DetectedField, DetectedFields, ExpiryPart, FieldFacts, FieldType, RawField, SelectOption,
};

const NON_TEXT_INPUTS: &[&str] = &[
    "hidden", "submit", "button", "checkbox", "radio", "file", "image", "reset",
];

static PASSWORD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(password|passwd|pwd|contrasena)").expect("password regex"));
static CARD_NUMBER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(ccnumber|ccnum|cardnumber|cardnum|creditcardnumber|creditcardnum|numerotarjeta|numerodetarjeta|tarjetanumero)")
        .expect("card number regex")
});
static CVV_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(cvv|cvc|csc|cvn|securitycode|cardsecurity|securitynumber|codigoseguridad|codseguridad|codigodeseguridad)")
        .expect("cvv regex")
});
static EXPIRY_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(expiry|expiration|expir\w*|expdate|ccexp|expmonth|expyear|vencimiento|fechaexpiracion)",
    )
    .expect("expiry regex")
});
static IDENTIFIER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(username|useremail|userid|userlogin|loginid|loginname|identifier|identificador|email|correo|nickname)")
        .expect("identifier regex")
});
static MONTH_NUMBER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(0?[1-9]|1[0-2])$").expect("month regex"));
static YEAR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(19|20)\d{2}$").expect("year regex"));
static PART_MONTH_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"month|^mm$|^mes|mes$").expect("month part regex"));
static PART_YEAR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"year|^yy(yy)?$|^ano|ano$").expect("year part regex"));

const EXACT_IDENTIFIER: &[&str] = &["user", "mail", "login", "nick", "usuario", "correo"];
const EXACT_EXPIRY: &[&str] = &[
    "exp",
    "expiry",
    "expmonth",
    "expyear",
    "mesexpiracion",
    "anoexpiracion",
];
const EXACT_CARD_NUMBER: &[&str] = &["pan"];

const MONTH_LABELS: &[&str] = &[
    "jan",
    "january",
    "feb",
    "february",
    "mar",
    "march",
    "apr",
    "april",
    "may",
    "jun",
    "june",
    "jul",
    "july",
    "aug",
    "august",
    "sep",
    "sept",
    "september",
    "oct",
    "october",
    "nov",
    "november",
    "dec",
    "december",
    "ene",
    "enero",
    "febrero",
    "marzo",
    "abril",
    "mayo",
    "junio",
    "julio",
    "agosto",
    "septiembre",
    "setiembre",
    "octubre",
    "noviembre",
    "diciembre",
    "janeiro",
    "fevereiro",
    "marco",
    "maio",
    "junho",
    "julho",
    "setembro",
    "outubro",
    "novembro",
    "dezembro",
];

/// Lowercase, strip Latin accents and keep only ASCII letters and digits, like NFD folding.
pub(crate) fn compact(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.to_lowercase().chars() {
        let folded = match ch {
            'á' | 'à' | 'â' | 'ä' | 'ã' | 'å' => 'a',
            'é' | 'è' | 'ê' | 'ë' => 'e',
            'í' | 'ì' | 'î' | 'ï' => 'i',
            'ó' | 'ò' | 'ô' | 'ö' | 'õ' => 'o',
            'ú' | 'ù' | 'û' | 'ü' => 'u',
            'ñ' => 'n',
            'ç' => 'c',
            'ý' | 'ÿ' => 'y',
            _ => ch,
        };
        if folded.is_ascii_lowercase() || folded.is_ascii_digit() {
            out.push(folded);
        }
    }
    out
}

fn any_key(keys: &[&str], pattern: &Regex) -> bool {
    keys.iter()
        .any(|key| !key.is_empty() && pattern.is_match(key))
}

/// Null when nothing marks the field as sensitive.
pub fn classify_field(raw: &RawField) -> Option<FieldType> {
    let tag = raw.tag.to_lowercase();
    if tag != "input" && tag != "select" {
        return None;
    }
    let input_type = raw.input_type.to_lowercase();
    if tag == "input" && NON_TEXT_INPUTS.contains(&input_type.as_str()) {
        return None;
    }

    let ac: HashSet<&str> = raw.autocomplete.split_whitespace().collect();
    let name = compact(&raw.name);
    let id = compact(&raw.id);
    let keys = [name.as_str(), id.as_str()];

    if tag == "input"
        && (input_type == "password"
            || ac.contains("current-password")
            || ac.contains("new-password"))
    {
        return Some(FieldType::Password);
    }
    if any_key(&keys, &PASSWORD_RE) {
        return Some(FieldType::Password);
    }

    if ac.contains("cc-number")
        || EXACT_CARD_NUMBER.contains(&name.as_str())
        || EXACT_CARD_NUMBER.contains(&id.as_str())
        || any_key(&keys, &CARD_NUMBER_RE)
    {
        return Some(FieldType::CardNumber);
    }
    if ac.contains("cc-csc") || any_key(&keys, &CVV_RE) {
        return Some(FieldType::CardCvv);
    }
    if ac.contains("cc-exp")
        || ac.contains("cc-exp-month")
        || ac.contains("cc-exp-year")
        || ac.contains("cc-exp-date")
    {
        return Some(FieldType::CardExpiry);
    }
    if EXACT_EXPIRY.contains(&name.as_str())
        || EXACT_EXPIRY.contains(&id.as_str())
        || any_key(&keys, &EXPIRY_RE)
    {
        return Some(FieldType::CardExpiry);
    }

    if tag == "input" && input_type == "email" {
        return Some(FieldType::Identifier);
    }
    if ac.contains("username") || ac.contains("email") || ac.contains("nickname") {
        return Some(FieldType::Identifier);
    }
    if EXACT_IDENTIFIER.contains(&name.as_str())
        || EXACT_IDENTIFIER.contains(&id.as_str())
        || any_key(&keys, &IDENTIFIER_RE)
    {
        return Some(FieldType::Identifier);
    }

    None
}

fn month_option_count(options: &[SelectOption]) -> usize {
    let mut count = 0;
    for option in options {
        let value = compact(&option.value);
        let label = compact(&option.label);
        let named =
            MONTH_LABELS.contains(&value.as_str()) || MONTH_LABELS.contains(&label.as_str());
        let numeric = MONTH_NUMBER_RE.is_match(&value) || MONTH_NUMBER_RE.is_match(&label);
        if named || numeric {
            count += 1;
        }
    }
    count
}

fn year_option_count(options: &[SelectOption]) -> usize {
    options
        .iter()
        .filter(|option| {
            YEAR_RE.is_match(option.value.trim()) || YEAR_RE.is_match(option.label.trim())
        })
        .count()
}

/// Only expiry when a card-number field shares the form, which keeps birthday pickers out.
fn looks_like_expiry(raw: &RawField) -> bool {
    if raw.tag.eq_ignore_ascii_case("select")
        && (month_option_count(&raw.options) >= 6 || year_option_count(&raw.options) >= 3)
    {
        return true;
    }
    let name = compact(&raw.name);
    let id = compact(&raw.id);
    let names = [
        "mm", "yy", "month", "year", "mes", "ano", "expmonth", "expyear",
    ];
    names.contains(&name.as_str()) || names.contains(&id.as_str())
}

fn expiry_part(raw: &RawField) -> Option<ExpiryPart> {
    if raw.autocomplete.contains("cc-exp-month") {
        return Some(ExpiryPart::Month);
    }
    if raw.autocomplete.contains("cc-exp-year") {
        return Some(ExpiryPart::Year);
    }
    let keys = [compact(&raw.name), compact(&raw.id)];
    let month = keys.iter().any(|key| PART_MONTH_RE.is_match(key));
    let year = keys.iter().any(|key| PART_YEAR_RE.is_match(key));
    if month == year {
        None
    } else if month {
        Some(ExpiryPart::Month)
    } else {
        Some(ExpiryPart::Year)
    }
}

pub fn to_detected(raw: &RawField, field_type: FieldType) -> DetectedField {
    let part = if field_type == FieldType::CardExpiry {
        expiry_part(raw)
    } else {
        None
    };
    DetectedField {
        selector: raw.selector.clone(),
        field_type,
        input_type: raw.tag.clone(),
        options: (!raw.options.is_empty()).then(|| raw.options.clone()),
        part,
        max_length: (raw.max_length > 0).then_some(raw.max_length),
        placeholder: (!raw.placeholder.is_empty()).then(|| raw.placeholder.clone()),
        pattern: (!raw.pattern.is_empty()).then(|| raw.pattern.clone()),
    }
}

/// One type per field, in order; null means not sensitive.
pub fn classify_fields(
    raw: &[RawField],
    model_types: Option<&[Option<FieldType>]>,
) -> Vec<Option<FieldType>> {
    let classified: Vec<Option<FieldType>> = raw
        .iter()
        .enumerate()
        .map(|(index, field)| {
            model_types
                .and_then(|types| types.get(index).copied().flatten())
                .or_else(|| classify_field(field))
        })
        .collect();
    let mut card_forms = HashSet::new();
    let mut card_anywhere = false;
    for (index, field) in raw.iter().enumerate() {
        if classified[index] == Some(FieldType::CardNumber) {
            card_anywhere = true;
            if field.form >= 0 {
                card_forms.insert(field.form);
            }
        }
    }
    raw.iter()
        .enumerate()
        .map(|(index, field)| {
            let card_context = if field.form >= 0 {
                card_forms.contains(&field.form)
            } else {
                card_anywhere
            };
            classified[index].or_else(|| {
                (card_context && looks_like_expiry(field)).then_some(FieldType::CardExpiry)
            })
        })
        .collect()
}

pub fn field_facts(raw: &[RawField]) -> Vec<FieldFacts> {
    raw.iter()
        .enumerate()
        .map(|(index, field)| FieldFacts {
            index,
            tag: field.tag.clone(),
            input_type: field.input_type.clone(),
            autocomplete: field.autocomplete.clone(),
            name: field.name.clone(),
            id: field.id.clone(),
            placeholder: field.placeholder.clone(),
            pattern: field.pattern.clone(),
            options: field.options.clone(),
        })
        .collect()
}

pub async fn detect_fields(
    raw: &[RawField],
    classify: Option<&dyn FieldClassifier>,
    kind: Option<FillKind>,
) -> DetectedFields {
    let model_types = match classify {
        Some(classifier) if !raw.is_empty() => {
            let facts = field_facts(raw);
            match classifier.classify(&facts, kind).await {
                Ok(Some(answer)) if answer.len() == raw.len() => Some(answer),
                _ => None,
            }
        }
        _ => None,
    };
    DetectedFields {
        raw: raw.to_vec(),
        types: classify_fields(raw, model_types.as_deref()),
    }
}
