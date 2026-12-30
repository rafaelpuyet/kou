//! Wires the `vault` tool's `fill` action to the browser session, approvals and automatic use.
use std::path::Path;
use std::sync::Arc;

use serde_json::{Map, Value, json};

use crate::tools::browser::BrowserSession;
use crate::vault::auto::{
    SAME_PAYMENT_MS, pays_alone, random_payment_id, reserve_payment, settle_payment,
};
use crate::vault::browser_fill::{
    BrowserVaultFiller, icon_links, locate, observed_amount, scripted_message,
};
use crate::vault::fill_parts::{check_credential, kind_of, payment_of};
use crate::vault::state::now_ms;
use crate::vault::{
    AutoUse, Credential, DescribeOptions, FieldClassifier, FillKind, Purchase, VaultAccess,
    VaultApproval, change_auto, describe_use, execute_fill_tracked, extract_base_domain,
    load_vault, opens_alone, plan_for_credential, validate_purchase, vault_access,
    vault_locked_message,
};

use super::context::{GateContext, gated_with_shown};
use super::params::opt_string;
use super::registry::ToolError;
use super::vault_support::{credential_id, vault_error_json};

const NO_PIN: &str = "the vault has no PIN yet; the person has to create one in Settings";
const NEXT: &str = "This `payment` id works once. When the page confirms or rejects the charge, mark it with `result`: until then the person sees it as not confirmed.";

fn amount_text(amount: f64) -> String {
    if amount.fract() == 0.0 {
        format!("{}", amount as i64)
    } else {
        format!("{amount}")
    }
}

#[allow(clippy::too_many_arguments)]
async fn fill_flow(
    data_dir: &Path,
    run_key: &str,
    session: &Arc<BrowserSession>,
    gate: &GateContext,
    classifier: Option<&dyn FieldClassifier>,
    id: &str,
    purpose: Option<String>,
    purchase: Option<Purchase>,
) -> Result<Value, ToolError> {
    let missing = json!({"error": format!("credential not found: {id}")});
    let access = vault_access(data_dir)
        .map_err(|error| ToolError::Failed(vault_error_json(error).to_string()))?;
    if matches!(access, VaultAccess::Unconfigured { .. }) {
        return Ok(json!({"error": NO_PIN}));
    }
    let stored = match load_vault(data_dir) {
        Ok(items) => items.into_iter().find(|item| item.id() == id),
        Err(error) => return Ok(vault_error_json(error)),
    };
    let Some(stored) = stored else {
        return Ok(missing);
    };
    let kind_name = stored.kind().to_owned();
    let kind = kind_of(&kind_name);
    if kind == FillKind::Card && purchase.is_none() {
        return Ok(json!({"error": "a card needs `purchase`: the person approves that amount"}));
    }
    let site = extract_base_domain(&session.open_url(run_key).await);
    if site.is_empty() {
        return Ok(
            json!({"error": "no site is open: open the sign-in or payment page with browser, then call fill"}),
        );
    }
    let locked = matches!(access, VaultAccess::Locked { .. });
    let open = !locked || opens_alone(data_dir, &stored);
    let early = if open {
        match check_credential(data_dir, id, &kind_name, &site, id) {
            Ok(credential) => Some(credential),
            Err(value) => return Ok(value),
        }
    } else {
        None
    };
    let page = match session.get_page(run_key).await {
        Ok(page) => page,
        Err(error) => return Ok(json!({"error": error})),
    };
    let filler = BrowserVaultFiller::new(session.clone(), page.clone(), site.clone());
    let found = match locate(session, &page, &filler, kind, &site, classifier).await {
        Ok(found) => found,
        Err(error) => return Ok(json!({"error": error})),
    };
    let receiver = found.receiver.clone();
    let mut args = Map::new();
    args.insert("action".to_owned(), json!("fill"));
    args.insert("type".to_owned(), json!(kind_name));
    args.insert("credentialId".to_owned(), json!(id));
    if kind == FillKind::Card {
        args.insert("requiresDeviceSignature".to_owned(), json!(true));
        args.insert("site".to_owned(), json!(site));
        if let Some(receiver) = &receiver {
            args.insert("receiver".to_owned(), json!(receiver));
        }
        if let Some(purchase) = &purchase {
            args.insert("amount".to_owned(), json!(purchase.amount));
            args.insert("currency".to_owned(), json!(purchase.currency));
        }
    }
    let args = Value::Object(args);
    let visited = session.visited(run_key);
    let payment = payment_of(
        purchase.as_ref(),
        &site,
        &visited,
        receiver.as_deref(),
        &found.targets,
    );
    let observed = match &payment {
        Some(payment) if early.is_some() => observed_amount(&page, &payment.purchase).await,
        _ => None,
    };
    let automatic = early.as_ref().is_some_and(|credential| {
        credential.auto().is_some()
            && (kind == FillKind::Login
                || (payment.is_some()
                    && pays_alone(
                        credential.auto(),
                        payment.as_ref().expect("checked"),
                        observed,
                        now_ms(),
                    )
                    .is_some()))
    });
    let same = if kind == FillKind::Card {
        purchase.as_ref().map(|purchase| {
            format!(
                "{} {} {}",
                purchase.currency,
                amount_text(purchase.amount),
                payment
                    .as_ref()
                    .map(|item| item.shop.as_str())
                    .unwrap_or("")
            )
        })
    } else {
        None
    };
    let before = session.started_payment(run_key);
    let step = before.filter(|before| {
        Some(&before.key) == same.as_ref()
            && before.card == id
            && now_ms().saturating_sub(before.at) < SAME_PAYMENT_MS
            && payment.as_ref().is_some_and(|payment| {
                payment
                    .parts
                    .iter()
                    .all(|part| before.left.iter().any(|left| left == part.as_str()))
            })
    });
    let initial_payment = if same.is_some() {
        Some(
            step.as_ref()
                .map(|step| step.payment.clone())
                .unwrap_or_else(random_payment_id),
        )
    } else {
        None
    };
    let icon_links = icon_links(&page).await;
    let use_payload = describe_use(DescribeOptions {
        data_dir,
        credential: &stored,
        site: site.clone(),
        receiver: receiver.clone(),
        visited: &visited,
        open: !locked,
        purpose,
        purchase: purchase.clone(),
        icon_links,
    })
    .await;
    let vault = VaultApproval::new(
        use_payload,
        automatic,
        initial_payment,
        kind == FillKind::Login,
    );
    let mut shown = Map::new();
    shown.insert("title".to_owned(), json!(stored.title()));
    shown.insert("site".to_owned(), json!(site));
    if let Some(receiver) = &receiver {
        shown.insert("receiver".to_owned(), json!(receiver));
    }
    let shown = Value::Object(shown);
    gated_with_shown(
        "vault",
        gate,
        &args,
        &shown,
        Some(vault.clone()),
        || async move {
            if !automatic
                && let Ok(Some(message)) = vault_locked_message(data_dir)
            {
                return Ok(json!({"error": message}));
            }
            let site_now = extract_base_domain(&session.open_url(run_key).await);
            if site_now != site {
                return Ok(json!({"error": format!("the page left {site} while the person was approving; open it again and call fill")}));
            }
            let chosen = vault.chosen().unwrap_or_else(|| id.to_owned());
            let credential = match check_credential(data_dir, &chosen, &kind_name, &site, id) {
                Ok(credential) => credential,
                Err(value) => return Ok(value),
            };
            let now = match locate(session, &page, &filler, kind, &site, classifier).await {
                Ok(found) => found,
                Err(error) => return Ok(json!({"error": error})),
            };
            if now.receiver != receiver {
                return Ok(json!({"error": format!(
                    "the card would now go to {}, not to {} as approved; call fill again",
                    now.receiver.as_deref().unwrap_or(&site),
                    receiver.as_deref().unwrap_or(&site)
                )}));
            }
            if extract_base_domain(&session.open_url(run_key).await) != site {
                return Ok(json!({"error": format!("the page left {site}; open it again and call fill")}));
            }
            let paid = if kind == FillKind::Card {
                payment_of(purchase.as_ref(), &site, &visited, now.receiver.as_deref(), &now.targets)
            } else {
                None
            };
            let asks_now = "this payment is no longer what the person allowed; call fill again and they will be asked";
            let shown_amount = if automatic {
                match &paid {
                    Some(paid) => {
                        let observed = observed_amount(&page, &paid.purchase).await;
                        match pays_alone(credential.auto(), paid, observed, now_ms()) {
                            Some(value) => Some(value),
                            None => return Ok(json!({"error": asks_now})),
                        }
                    }
                    None => None,
                }
            } else {
                None
            };
            let counted = match (&paid, shown_amount) {
                (Some(paid), Some(shown_amount)) => {
                    match reserve_payment(data_dir, &chosen, paid, shown_amount, now_ms()) {
                        Ok(Some(counted)) => Some(counted),
                        Ok(None) => return Ok(json!({"error": asks_now})),
                        Err(error) => return Ok(vault_error_json(error)),
                    }
                }
                _ => None,
            };
            let plan = plan_for_credential(
                &chosen,
                stored.title(),
                kind,
                &site,
                now.receiver.clone(),
                now.targets.clone(),
                &credential,
            );
            let runner = now.receiver.clone().unwrap_or_else(|| site.clone());
            let scripted = if extract_base_domain(&session.open_url(run_key).await) != site {
                Some(asks_now.to_owned())
            } else if session.ran_code(&page, &[runner]).await {
                Some(scripted_message())
            } else {
                None
            };
            if let Some(message) = scripted {
                if let Some(counted) = &counted {
                    let _ = settle_payment(data_dir, &chosen, counted, None);
                }
                return Ok(json!({"error": message}));
            }
            let run = execute_fill_tracked(plan, &filler).await;
            let used = !run.typed.is_empty();
            let continues = match &counted {
                Some(counted) => counted.before.is_some(),
                None => step.as_ref().is_some_and(|step| step.card == chosen),
            };
            if step.is_some() && !continues {
                vault.set_payment(Some(random_payment_id()));
            }
            let reference = vault.payment();
            vault.told(if used && !continues {
                Some(chosen.clone())
            } else {
                None
            });
            if used
                && same.is_some()
                && let Some(reference) = &reference
            {
                let left: Vec<String> = run
                    .keys
                    .iter()
                    .filter(|key| {
                        !run.typed.contains(key)
                            && (!continues
                                || step
                                    .as_ref()
                                    .is_none_or(|step| step.left.contains(&key.as_str().to_owned())))
                    })
                    .map(|key| key.as_str().to_owned())
                    .collect();
                if !left.is_empty() {
                    session.set_started_payment(
                        run_key,
                        Some(crate::vault::StartedPayment {
                            payment: reference.clone(),
                            key: same.clone().unwrap_or_default(),
                            left,
                            card: chosen.clone(),
                            at: now_ms(),
                        }),
                    );
                } else {
                    session.set_started_payment(run_key, None);
                }
            }
            if let Some(counted) = &counted {
                let missing = if used {
                    Some(
                        run.keys
                            .iter()
                            .filter(|key| !run.typed.contains(key))
                            .map(|key| key.as_str().to_owned())
                            .collect(),
                    )
                } else {
                    None
                };
                let _ = settle_payment(data_dir, &chosen, counted, missing);
            } else if vault.remember() && used {
                let _ = change_auto(data_dir, &chosen, |_| {
                    Ok(Some(Some(AutoUse::default())))
                });
            }
            let mut value = run.outcome.to_json();
            if let Some(object) = value.as_object_mut() {
                if used
                    && same.is_some()
                    && let Some(reference) = &reference
                {
                    object.insert("payment".to_owned(), json!(reference));
                    object.insert("next".to_owned(), json!(NEXT));
                }
                let title = match &credential {
                    Credential::Login { title, .. } | Credential::Card { title, .. } => title,
                };
                if chosen != id {
                    object.insert("used".to_owned(), json!(title));
                }
            }
            Ok(value)
        },
    )
    .await
}

pub(crate) async fn fill_action(
    data_dir: &Path,
    run_key: &str,
    session: &Arc<BrowserSession>,
    gate: &GateContext,
    classifier: Option<&dyn FieldClassifier>,
    args: &Value,
) -> Result<Value, ToolError> {
    let Some(id) = credential_id(args) else {
        return Err(ToolError::Failed(
            "vault 'fill' requires credentialId".to_owned(),
        ));
    };
    let purpose = opt_string(args, "purpose")?;
    let purchase = validate_purchase(args.get("purchase"))
        .map_err(|message| ToolError::Failed(format!("invalid purchase: {message}")))?;
    fill_flow(
        data_dir, run_key, session, gate, classifier, &id, purpose, purchase,
    )
    .await
}
