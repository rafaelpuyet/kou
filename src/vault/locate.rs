//! Finds where a credential may be typed, always in visible fields. A login stays in its site:
//! the page or a frame of the same site, in a form that posts there. A card belongs to no site,
//! so it may go to a payment provider, but to a single receiver.
use std::collections::HashSet;

use super::classifier::{FieldClassifier, FillKind};
use super::detector::{
    DetectedField, FieldType, RawField, classify_field, detect_fields, to_detected,
};
pub use super::locate_page::{FieldTarget, FrameSnapshot, LocatedFields, PageSnapshot};
use super::locate_page::{address_of, is_encrypted, is_home, resolve_sends};
use super::validate::extract_base_domain;

const TEXT_INPUTS: &[&str] = &["text", "tel", "number", "email"];

#[derive(Debug, Clone)]
struct Candidate {
    frame: usize,
    raw: RawField,
    index: usize,
    receiver: String,
    field: DetectedField,
}

fn wanted(field_type: Option<FieldType>, kind: FillKind) -> bool {
    let Some(field_type) = field_type else {
        return false;
    };
    let card = matches!(
        field_type,
        FieldType::CardNumber | FieldType::CardExpiry | FieldType::CardCvv
    );
    match kind {
        FillKind::Card => card,
        FillKind::Login => !card,
    }
}

fn together(item: &Candidate, password: &Candidate) -> bool {
    item.frame == password.frame && item.raw.form == password.raw.form
}

fn before(item: &Candidate, password: &Candidate) -> bool {
    item.index < password.index
}

/// One password box and the user name that goes with it: a page can also hold a sign-up form or
/// a newsletter box, and those must stay empty.
fn pick_login(fields: &[Candidate], spare: &[Candidate]) -> Vec<Candidate> {
    let passwords: Vec<Candidate> = fields
        .iter()
        .filter(|item| item.field.field_type == FieldType::Password)
        .cloned()
        .collect();
    let password = passwords
        .iter()
        .find(|item| !item.raw.autocomplete.contains("new-password"))
        .or_else(|| passwords.first())
        .cloned();
    let identifiers: Vec<Candidate> = fields
        .iter()
        .filter(|item| item.field.field_type == FieldType::Identifier)
        .cloned()
        .collect();
    let Some(password) = password else {
        return identifiers.into_iter().take(1).collect();
    };
    let mut identifier = identifiers
        .iter()
        .rev()
        .find(|item| together(item, &password) && before(item, &password))
        .cloned();
    if identifier.is_none() {
        identifier = spare
            .iter()
            .rev()
            .find(|item| together(item, &password) && before(item, &password))
            .cloned();
    }
    if identifier.is_none() {
        identifier = identifiers
            .iter()
            .find(|item| together(item, &password))
            .cloned();
    }
    match identifier {
        Some(identifier) => vec![identifier, password],
        None => vec![password],
    }
}

/// The page's own fields first; otherwise the one provider that holds them. None when several.
fn pick_card(fields: &[Candidate]) -> Option<Vec<Candidate>> {
    let own: Vec<Candidate> = fields
        .iter()
        .filter(|item| item.receiver.is_empty())
        .cloned()
        .collect();
    let others: Vec<Candidate> = fields
        .iter()
        .filter(|item| !item.receiver.is_empty())
        .cloned()
        .collect();
    let holds_number = |items: &[Candidate]| {
        items
            .iter()
            .any(|item| item.field.field_type == FieldType::CardNumber)
    };
    if holds_number(&own) || others.is_empty() {
        return Some(own);
    }
    let receivers: HashSet<&str> = others.iter().map(|item| item.receiver.as_str()).collect();
    if receivers.len() > 1 {
        return None;
    }
    if holds_number(&others) || own.is_empty() {
        Some(others)
    } else {
        Some(own)
    }
}

pub async fn locate_fields(
    page: &PageSnapshot,
    kind: FillKind,
    site: &str,
    classify: Option<&dyn FieldClassifier>,
) -> Result<LocatedFields, String> {
    let mut fields: Vec<Candidate> = Vec::new();
    let mut spare: Vec<Candidate> = Vec::new();
    let mut hidden = false;
    let mut foreign_form = String::new();
    let mut foreign_frame = String::new();
    let mut exposed = String::new();
    let mut several = false;

    for (frame_index, frame) in page.frames.iter().enumerate() {
        let address = address_of(&page.frames, frame_index);
        let own = extract_base_domain(&address) == site;
        let detected =
            detect_fields(&frame.fields, if own { classify } else { None }, Some(kind)).await;
        let raw = detected.raw;
        let types = detected.types;
        if raw.is_empty() {
            continue;
        }
        if !own {
            if !types.iter().any(|field_type| wanted(*field_type, kind)) {
                continue;
            }
            if kind == FillKind::Login {
                let domain = extract_base_domain(&address);
                foreign_frame = if domain.is_empty() {
                    "another site".to_owned()
                } else {
                    domain
                };
                continue;
            }
        }
        let visible_frame = frame.shown;
        for (index, item) in raw.iter().enumerate() {
            let field_type = types.get(index).copied().flatten();
            let text = kind == FillKind::Login
                && field_type.is_none()
                && item.tag.eq_ignore_ascii_case("input")
                && TEXT_INPUTS.contains(&item.input_type.to_lowercase().as_str())
                && classify_field(item).is_none();
            if !wanted(field_type, kind) && !text {
                continue;
            }
            let sends = resolve_sends(item, &address);
            if !item.shown || !visible_frame {
                if !text {
                    hidden = true;
                }
                continue;
            }
            if kind == FillKind::Card {
                let mut route = vec![address.clone()];
                route.extend(sends.iter().cloned());
                let open = route.iter().find(|step| !is_encrypted(step.as_str()));
                let others: HashSet<String> = route
                    .iter()
                    .map(|step| extract_base_domain(step.as_str()))
                    .filter(|domain| domain != site)
                    .collect();
                if let Some(open) = open {
                    let domain = extract_base_domain(open.as_str());
                    exposed = if domain.is_empty() {
                        "another address".to_owned()
                    } else {
                        domain
                    };
                } else if others.len() > 1 || others.contains("") {
                    several = true;
                } else if let Some(field_type) = field_type {
                    let receiver = others.iter().next().cloned().unwrap_or_default();
                    fields.push(Candidate {
                        frame: frame_index,
                        raw: item.clone(),
                        index,
                        receiver,
                        field: to_detected(item, field_type),
                    });
                }
                continue;
            }
            let outside = sends
                .iter()
                .find(|target| extract_base_domain(target.as_str()) != site);
            if let Some(outside) = outside {
                if !text {
                    let domain = extract_base_domain(outside.as_str());
                    foreign_form = if domain.is_empty() {
                        "another address".to_owned()
                    } else {
                        domain
                    };
                }
                continue;
            }
            let mut route = vec![address.clone()];
            route.extend(sends.iter().cloned());
            let open = route
                .iter()
                .find(|step| !is_encrypted(step.as_str()) && !is_home(step.as_str()));
            if let Some(open) = open {
                if !text {
                    let domain = extract_base_domain(open.as_str());
                    exposed = if domain.is_empty() {
                        "another address".to_owned()
                    } else {
                        domain
                    };
                }
                continue;
            }
            let candidate = Candidate {
                frame: frame_index,
                raw: item.clone(),
                index,
                receiver: String::new(),
                field: to_detected(item, field_type.unwrap_or(FieldType::Identifier)),
            };
            if text {
                spare.push(candidate);
            } else {
                fields.push(candidate);
            }
        }
    }

    let picked = if kind == FillKind::Login {
        Some(pick_login(&fields, &spare))
    } else {
        pick_card(&fields)
    };
    let targets: Vec<Candidate> = picked.clone().unwrap_or_default();
    // A card number left out for its receiver must not end in a fill of the rest.
    let complete = kind == FillKind::Login
        || targets
            .iter()
            .any(|item| item.field.field_type == FieldType::CardNumber)
        || (exposed.is_empty() && !several);
    if !targets.is_empty() && complete {
        let receiver = targets[0].receiver.clone();
        return Ok(LocatedFields {
            targets: targets
                .into_iter()
                .map(|item| FieldTarget {
                    frame: item.frame,
                    field: item.field,
                })
                .collect(),
            receiver: (!receiver.is_empty()).then_some(receiver),
        });
    }
    if picked.is_none() || several {
        return Err("not filled: the card fields on this page belong to several sites. Use browser handoff so the person decides".to_owned());
    }
    if !exposed.is_empty() {
        return Err(format!(
            "not filled: the {kind} would travel to {exposed} without encryption (no https)"
        ));
    }
    if !foreign_form.is_empty() {
        return Err(format!(
            "not filled: this form sends its data to {foreign_form}, not to {site}. Use browser handoff so the person decides"
        ));
    }
    if !foreign_frame.is_empty() {
        return Err(format!(
            "not filled: the {kind} fields are inside a frame of {foreign_frame}, not of {site}. Use browser handoff"
        ));
    }
    if hidden {
        return Err("not filled: the only credential fields on this page are invisible".to_owned());
    }
    Err(format!(
        "no {kind} fields on this page; open the page that asks for them and call fill again"
    ))
}
