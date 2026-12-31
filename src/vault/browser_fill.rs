//! Browser side of a vault fill: one snapshot, typed fields and the page facts a payment needs.
use std::sync::Arc;
use std::time::Duration;

use futures_util::future::BoxFuture;
use serde_json::Value;

use crate::tools::browser::backend::{ActTarget, PageDriver};
use crate::tools::browser::session_protection::READ_BODY_JS;
use crate::tools::browser::{
    BrowserSession, FieldType as BrowserFieldType, FilledValue, ProtectedField,
};
use crate::vault::{
    BrowserFiller, FieldClassifier, FieldFiller, FieldTarget, FieldType, FillKind, FrameSnapshot,
    PageSnapshot, Purchase, RawField, SETTLE_MS, SNAPSHOT_FIELDS_JS, VaultFillPlan, kept_value,
    largest_shown, locate_fields,
};

const LOAD_TIMEOUT_MS: u64 = 15_000;
const FRAMES_TIMEOUT_MS: u64 = 5_000;
const PAYS_TIMEOUT_MS: u64 = 5_000;
const ICON_LINKS_JS: &str = "Array.from(document.querySelectorAll('link[rel~=\"icon\"], link[rel=\"apple-touch-icon\"]')).sort((a,b)=>Number(b.rel.startsWith('apple'))-Number(a.rel.startsWith('apple'))).map((link)=>link.href)";

fn parse_fields(value: Value) -> Vec<RawField> {
    let items = match value {
        Value::Array(items) => items,
        Value::Object(mut object) => match object.remove("fields") {
            Some(Value::Array(items)) => items,
            _ => return Vec::new(),
        },
        _ => return Vec::new(),
    };
    items
        .into_iter()
        .filter_map(|item| serde_json::from_value::<RawField>(item).ok())
        .collect()
}

fn browser_field_type(field_type: FieldType) -> BrowserFieldType {
    match field_type {
        FieldType::Identifier => BrowserFieldType::Identifier,
        FieldType::Password => BrowserFieldType::Password,
        FieldType::CardNumber => BrowserFieldType::CardNumber,
        FieldType::CardExpiry => BrowserFieldType::CardExpiry,
        FieldType::CardCvv => BrowserFieldType::CardCvv,
    }
}

pub struct BrowserVaultFiller {
    session: Arc<BrowserSession>,
    page: Arc<dyn PageDriver>,
    site: String,
}

impl BrowserVaultFiller {
    pub fn new(session: Arc<BrowserSession>, page: Arc<dyn PageDriver>, site: String) -> Self {
        BrowserVaultFiller {
            session,
            page,
            site,
        }
    }
}

impl FieldFiller for BrowserVaultFiller {
    fn protect<'a>(&'a self, plan: &'a VaultFillPlan) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            let fields: Vec<ProtectedField> = plan
                .targets()
                .iter()
                .map(|target| ProtectedField {
                    frame: target.frame,
                    selector: target.field.selector.clone(),
                })
                .collect();
            let values: Vec<FilledValue> = plan
                .targets()
                .iter()
                .filter(|target| !target.value().is_empty())
                .map(|target| {
                    FilledValue::new(
                        target.value().to_owned(),
                        browser_field_type(target.field.field_type),
                    )
                })
                .collect();
            self.session
                .register_protection(&fields, &values, &self.page, &self.site);
            if let Some(receiver) = plan.receiver() {
                self.session
                    .register_protection(&[], &values, &self.page, receiver);
            }
        })
    }

    fn fill_field<'a>(&'a self, target: &'a FieldTarget, value: &'a str) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            let act = ActTarget {
                selector: Some(target.field.selector.clone()),
                frame: target.frame,
                at: None,
            };
            if target.field.input_type == "select" {
                return self.page.select(&act, value).await.is_ok();
            }
            let read = match self.page.fill(&act, value).await {
                Ok(read) => read,
                Err(_) => {
                    let _ = self.page.fill(&act, "").await;
                    return false;
                }
            };
            tokio::time::sleep(Duration::from_millis(SETTLE_MS)).await;
            if kept_value(&target.field, value, &read) {
                return true;
            }
            let expression = format!(
                "(() => {{ const el = document.querySelector({}); return el ? el.value : null; }})()",
                serde_json::to_string(&target.field.selector).unwrap_or_else(|_| "\"\"".to_owned())
            );
            if let Ok(Value::String(current)) =
                self.page.evaluate_owned(target.frame, expression).await
                && kept_value(&target.field, value, &current)
            {
                return true;
            }
            let _ = self.page.fill(&act, "").await;
            match self.page.fill(&act, value).await {
                Ok(again) => {
                    tokio::time::sleep(Duration::from_millis(SETTLE_MS)).await;
                    if kept_value(&target.field, value, &again) {
                        return true;
                    }
                }
                Err(_) => return false,
            }
            let _ = self.page.fill(&act, "").await;
            false
        })
    }
}

impl BrowserFiller for BrowserVaultFiller {
    fn snapshot<'a>(&'a self) -> BoxFuture<'a, Result<PageSnapshot, String>> {
        Box::pin(async move {
            self.page
                .wait_for_load_state("domcontentloaded", LOAD_TIMEOUT_MS)
                .await;
            self.page
                .wait_for_load_state("load", FRAMES_TIMEOUT_MS)
                .await;
            let mut urls = self.page.frame_urls().await;
            if urls.is_empty() {
                urls.push(self.page.url().await);
            }
            let mut frames = Vec::with_capacity(urls.len());
            for (index, url) in urls.into_iter().enumerate() {
                let fields = match self.page.evaluate(index, SNAPSHOT_FIELDS_JS).await {
                    Ok(value) => parse_fields(value),
                    Err(_) => Vec::new(),
                };
                frames.push(FrameSnapshot {
                    url,
                    shown: true,
                    parent: None,
                    fields,
                });
            }
            Ok(PageSnapshot { frames })
        })
    }
}

pub fn scripted_message() -> String {
    "not filled: eval ran in this tab or in another open tab of the site. Close that tab or open this page again with browser, then call fill before using eval there".to_owned()
}

async fn page_text(page: &Arc<dyn PageDriver>) -> Option<String> {
    let read = async {
        let urls = page.frame_urls().await;
        let count = urls.len().max(1);
        let mut texts = Vec::with_capacity(count);
        for index in 0..count {
            match page.evaluate(index, READ_BODY_JS).await {
                Ok(Value::String(text)) => texts.push(text),
                Ok(_) => texts.push(String::new()),
                Err(_) => return None,
            }
        }
        Some(texts.join("\n"))
    };
    tokio::time::timeout(Duration::from_millis(PAYS_TIMEOUT_MS), read)
        .await
        .ok()
        .flatten()
}

pub async fn observed_amount(page: &Arc<dyn PageDriver>, purchase: &Purchase) -> Option<f64> {
    let text = page_text(page).await?;
    largest_shown(&text, purchase.amount, &purchase.currency)
}

pub async fn icon_links(page: &Arc<dyn PageDriver>) -> Vec<String> {
    match page.evaluate_owned(0, ICON_LINKS_JS.to_owned()).await {
        Ok(Value::Array(items)) => items
            .into_iter()
            .filter_map(|item| item.as_str().map(str::to_owned))
            .collect(),
        _ => Vec::new(),
    }
}

pub async fn locate(
    session: &BrowserSession,
    page: &Arc<dyn PageDriver>,
    filler: &BrowserVaultFiller,
    kind: FillKind,
    site: &str,
    classifier: Option<&dyn FieldClassifier>,
) -> Result<crate::vault::LocatedFields, String> {
    if session.ran_code(page, &[site.to_owned()]).await {
        return Err(scripted_message());
    }
    let snapshot = filler.snapshot().await?;
    locate_fields(&snapshot, kind, site, classifier).await
}
