use std::sync::Arc;

use serde_json::Value;

use super::backend::{PageDriver, ScreenshotRequest, page_id};
use super::redaction::{MASKED, contains_secret, redact_secrets, secret_variants};
use super::session_state::{
    FilledSite as FilledSiteEntry, ProtectedPage as ProtectedPageEntry, SessionInner, push_unique,
};

pub const READ_BODY_JS: &str = "document.body ? document.body.innerText : \"\"";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FieldType {
    Identifier,
    Password,
    CardNumber,
    CardExpiry,
    CardCvv,
}

impl FieldType {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "identifier" => Some(Self::Identifier),
            "password" => Some(Self::Password),
            "card-number" => Some(Self::CardNumber),
            "card-expiry" => Some(Self::CardExpiry),
            "card-cvv" => Some(Self::CardCvv),
            _ => None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct FilledValue {
    pub value: String,
    pub field_type: FieldType,
}

impl FilledValue {
    pub fn new(value: impl Into<String>, field_type: FieldType) -> Self {
        FilledValue {
            value: value.into(),
            field_type,
        }
    }
}

/// A field the vault fills, tied to its frame and selector.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProtectedField {
    pub frame: usize,
    pub selector: String,
}

/// Passwords, card numbers and long, mostly numeric identifiers are secret on any page. A CVV, an
/// expiry or an email is only secret where it was filled: elsewhere it is ordinary text.
fn secret_everywhere(item: &FilledValue) -> bool {
    if matches!(item.field_type, FieldType::Password | FieldType::CardNumber) {
        return true;
    }
    let digits = item.value.chars().filter(char::is_ascii_digit).count();
    let alnum = item.value.chars().filter(|ch| ch.is_alphanumeric()).count();
    digits >= 8 && digits * 2 >= alnum
}

/// A month or a year on its own identifies nothing, and hiding it would hide half of any page.
fn identifies_nothing(item: &FilledValue) -> bool {
    if item.field_type != FieldType::CardExpiry {
        return false;
    }
    let trimmed = item.value.trim();
    if trimmed.is_empty() || !trimmed.chars().all(|ch| ch.is_ascii_digit()) {
        return false;
    }
    let count = trimmed.chars().count();
    let simple = count == 1 || count == 2 || count == 4;
    let has_month = count == 4
        && matches!(
            &trimmed[0..2],
            "01" | "02" | "03" | "04" | "05" | "06" | "07" | "08" | "09" | "10" | "11" | "12"
        );
    simple && !has_month
}

/// Called by the vault right before it types: from here on these values never cross the tool.
pub fn register_protection(
    inner: &SessionInner,
    fields: &[ProtectedField],
    values: &[FilledValue],
    page: &Arc<dyn PageDriver>,
    site: &str,
) {
    let id = page_id(page);
    {
        let mut state = inner.lock();
        let entry = state
            .protected_pages
            .entry(id)
            .or_insert_with(|| ProtectedPageEntry::new(page.clone()));
        entry.page = page.clone();
        entry.fields.extend(fields.iter().cloned());
    }
    let id = page_id(page);
    let mut secrets = Vec::new();
    let mut everywhere = Vec::new();
    for item in values {
        if identifies_nothing(item) {
            continue;
        }
        for variant in secret_variants(&item.value) {
            push_unique(&mut secrets, variant.clone());
            if secret_everywhere(item) {
                push_unique(&mut everywhere, variant);
            }
        }
    }
    let mut state = inner.lock();
    let filled = state
        .filled_sites
        .entry(site.to_owned())
        .or_insert_with(|| FilledSiteEntry {
            secrets: Vec::new(),
            tabs: std::collections::HashMap::new(),
        });
    filled.tabs.insert(id, true);
    for secret in secrets {
        push_unique(&mut filled.secrets, secret);
    }
    for secret in everywhere {
        push_unique(&mut state.protected_secrets, secret);
    }
}

impl ProtectedPageEntry {
    fn new(page: Arc<dyn PageDriver>) -> Self {
        ProtectedPageEntry {
            page,
            fields: Vec::new(),
        }
    }
}

async fn is_on_site(page: &Arc<dyn PageDriver>, site: &str) -> bool {
    let urls = page.frame_urls().await;
    urls.iter()
        .any(|url| crate::vault::extract_base_domain(url) == site)
}

/// A tab that visits a filled site stays covered through the redirects and links that follow.
pub async fn track_filled_tab(inner: &SessionInner, page: &Arc<dyn PageDriver>) {
    let sites: Vec<String> = inner.lock().filled_sites.keys().cloned().collect();
    for site in sites {
        if is_on_site(page, &site).await {
            let mut state = inner.lock();
            if let Some(filled) = state.filled_sites.get_mut(&site) {
                filled.tabs.insert(page_id(page), true);
            }
        }
    }
}

/// The agent itself opened another site in this tab: what it shows no longer comes from the fill.
pub async fn release_page(inner: &SessionInner, page: &Arc<dyn PageDriver>, from: &str) {
    let current = page.url().await;
    let site = crate::vault::extract_base_domain(&current);
    inner
        .lock()
        .visited
        .insert(page_id(page), vec![site.clone()]);
    if crate::vault::extract_base_domain(from) == site {
        return;
    }
    let sites: Vec<String> = inner.lock().filled_sites.keys().cloned().collect();
    let id = page_id(page);
    for site in sites {
        if !is_on_site(page, &site).await {
            let mut state = inner.lock();
            if let Some(filled) = state.filled_sites.get_mut(&site)
                && filled.tabs.get(&id) == Some(&true)
            {
                filled.tabs.insert(id, false);
            }
        }
    }
}

/// Going back can return to a page that shows the filled values.
pub fn hold_page(inner: &SessionInner, page: &Arc<dyn PageDriver>) {
    let id = page_id(page);
    let mut state = inner.lock();
    for filled in state.filled_sites.values_mut() {
        if filled.tabs.contains_key(&id) {
            filled.tabs.insert(id, true);
        }
    }
}

async fn secrets_for(inner: &SessionInner, page: Option<&Arc<dyn PageDriver>>) -> Vec<String> {
    let (protected, sites) = {
        let state = inner.lock();
        (
            state.protected_secrets.clone(),
            state
                .filled_sites
                .iter()
                .map(|(site, filled)| (site.clone(), filled.secrets.clone(), filled.tabs.clone()))
                .collect::<Vec<_>>(),
        )
    };
    let mut secrets = protected;
    for (site, site_secrets, tabs) in sites {
        if let Some(page) = page {
            let on_tab = tabs.get(&page_id(page)) == Some(&true);
            if !on_tab && !is_on_site(page, &site).await {
                continue;
            }
        }
        for secret in site_secrets {
            push_unique(&mut secrets, secret);
        }
    }
    secrets
}

pub async fn has_secrets(inner: &SessionInner, page: &Arc<dyn PageDriver>) -> bool {
    !secrets_for(inner, Some(page)).await.is_empty()
}

/// True while a filled document is still open: code and vision questions are closed, not filtered.
pub fn has_protection(inner: &SessionInner) -> bool {
    inner
        .lock()
        .protected_pages
        .values()
        .any(|entry| !entry.page.is_closed())
}

/// The filled fields that are still on the page.
pub async fn fields_for(inner: &SessionInner, page: &Arc<dyn PageDriver>) -> Vec<ProtectedField> {
    let fields = inner
        .lock()
        .protected_pages
        .get(&page_id(page))
        .map(|entry| entry.fields.clone())
        .unwrap_or_default();
    let mut live = Vec::new();
    for field in fields {
        if page.selector_exists(field.frame, &field.selector).await {
            live.push(field);
        }
    }
    live
}

pub fn clear_protection_for_page(inner: &SessionInner, page: &Arc<dyn PageDriver>) {
    let id = page_id(page);
    let mut state = inner.lock();
    state.protected_pages.remove(&id);
    state.scripted_pages.remove(&id);
}

pub async fn leaks(inner: &SessionInner, page: &Arc<dyn PageDriver>, value: &str) -> bool {
    let secrets = secrets_for(inner, Some(page)).await;
    contains_secret(value, &secrets)
}

/// Any page-controlled string that crosses the tool boundary, including titles, URLs and errors.
/// What cannot be masked in place is masked whole.
pub async fn clean(
    inner: &SessionInner,
    page: Option<&Arc<dyn PageDriver>>,
    value: &str,
) -> String {
    let secrets = secrets_for(inner, page).await;
    let text = redact_secrets(value, &secrets);
    if contains_secret(&text, &secrets) {
        MASKED.to_owned()
    } else {
        text
    }
}

pub async fn meta(inner: &SessionInner, page: &Arc<dyn PageDriver>) -> (String, String) {
    let url = clean(inner, Some(page), &page.url().await).await;
    let title = clean(inner, Some(page), &page.title().await).await;
    (url, title)
}

/// True on a filled document and on one where the browser put the values back, as when going back.
pub async fn holds_values(inner: &SessionInner, page: &Arc<dyn PageDriver>) -> bool {
    if inner.lock().protected_pages.contains_key(&page_id(page)) {
        return true;
    }
    let secrets = secrets_for(inner, Some(page)).await;
    if secrets.is_empty() {
        return false;
    }
    let frames = page.frame_urls().await.len().max(1);
    for frame in 0..frames {
        let values = page.input_values(frame).await;
        if values.iter().any(|value| contains_secret(value, &secrets)) {
            return true;
        }
    }
    false
}

/// A tab of the same site can read this one, and a blank tab belongs to the site that opened it.
pub async fn ran_code(inner: &SessionInner, page: &Arc<dyn PageDriver>, sites: &[String]) -> bool {
    let scripted: Vec<Arc<dyn PageDriver>> =
        inner.lock().scripted_pages.values().cloned().collect();
    let id = page_id(page);
    for other in scripted {
        if page_id(&other) == id {
            return true;
        }
        if other.is_closed() {
            continue;
        }
        let domain = crate::vault::extract_base_domain(&other.url().await);
        if domain.is_empty() || sites.iter().any(|site| site == &domain) {
            return true;
        }
    }
    false
}

pub fn mark_scripted(inner: &SessionInner, page: &Arc<dyn PageDriver>) {
    inner
        .lock()
        .scripted_pages
        .insert(page_id(page), page.clone());
}

/// What a screenshot must cover: the filled fields, any box holding a value and any text repeating it.
pub async fn screenshot_masks(
    inner: &SessionInner,
    page: &Arc<dyn PageDriver>,
) -> Result<ScreenshotRequest, String> {
    let fields = fields_for(inner, page).await;
    let mut request = ScreenshotRequest {
        mask_selectors: fields
            .iter()
            .map(|field| (field.frame, field.selector.clone()))
            .collect(),
        ..ScreenshotRequest::default()
    };
    let secrets = secrets_for(inner, Some(page)).await;
    if secrets.is_empty() {
        return Ok(request);
    }
    let frames = page.frame_urls().await.len().max(1);
    for frame in 0..frames {
        let values = page.input_values(frame).await;
        let holding: Vec<usize> = values
            .iter()
            .enumerate()
            .filter(|(_, value)| contains_secret(value, &secrets))
            .map(|(index, _)| index)
            .collect();
        if !holding.is_empty() {
            request.mask_input_indices.push((frame, holding));
        }
        let text = match page.evaluate(frame, READ_BODY_JS).await {
            Ok(Value::String(text)) => text,
            _ => String::new(),
        };
        if !contains_secret(&text, &secrets) {
            continue;
        }
        let redacted = redact_secrets(&text, &secrets);
        if contains_secret(&redacted, &secrets) {
            return Err(
                "the page shows a protected credential; no screenshot was taken".to_owned(),
            );
        }
        for secret in &secrets {
            if text.contains(secret) {
                request.mask_texts.push((frame, secret.clone()));
            }
        }
    }
    Ok(request)
}
