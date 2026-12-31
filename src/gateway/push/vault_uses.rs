//! What stays in the chat of an account or card used, and how a payment's outcome is settled.
use std::sync::Arc;

use kou_protocol::{
    NoticeCode, NoticeEvent, PaymentEvent, PaymentResult, PushEvent, TextParam, TextParams,
    VaultUseType,
};

use super::messages::session_extra;
use crate::gateway::devices::now_ms;
use crate::gateway::event_store::EventStore;
use crate::gateway::router::GatewayState;
use crate::vault::{SettledPayment, VaultApproval};

fn amount_text(amount: f64) -> String {
    if amount.fract() == 0.0 {
        format!("{}", amount as i64)
    } else {
        format!("{amount}")
    }
}

fn param_text(params: &TextParams, key: &str) -> Option<String> {
    match params.get(key)? {
        TextParam::Text(text) => Some(text.clone()),
        TextParam::Number(number) => Some(number.to_string()),
    }
}

/// Spawns the notice that waits for what was actually used. A denial leaves nothing in the chat.
pub fn spawn_tell_use(state: Arc<GatewayState>, vault: VaultApproval, session_id: String) {
    tokio::spawn(async move {
        let Some(chosen) = vault.wait_used().await else {
            return;
        };
        let Some(events) = state.events.clone() else {
            return;
        };
        let Some(account) = vault
            .payload
            .accounts
            .iter()
            .find(|account| account.id == chosen)
        else {
            return;
        };
        let title = account.title.clone();
        let payload = &vault.payload;
        let site = payload.site.clone();
        let shop = payload
            .purchase
            .as_ref()
            .and_then(|purchase| purchase.shop.clone().or_else(|| purchase.site.clone()))
            .unwrap_or_else(|| site.clone());
        let text = match &payload.purchase {
            None => format!("Signed in to {site} with {title}"),
            Some(purchase) => format!(
                "{} {} to {shop} with {title}",
                amount_text(purchase.amount),
                purchase.currency
            ),
        };
        let mut params = TextParams::new();
        params.insert("title".to_owned(), TextParam::Text(title));
        params.insert("site".to_owned(), TextParam::Text(site));
        params.insert("shop".to_owned(), TextParam::Text(shop));
        if let Some(last4) = &account.last4 {
            params.insert("last4".to_owned(), TextParam::Text(last4.clone()));
        }
        if let Some(purchase) = &payload.purchase {
            params.insert("amount".to_owned(), TextParam::Number(purchase.amount));
            params.insert(
                "currency".to_owned(),
                TextParam::Text(purchase.currency.clone()),
            );
        }
        if let Some(payment) = vault.payment() {
            params.insert("payment".to_owned(), TextParam::Text(payment));
        }
        if let Some(logo) = &payload.logo {
            params.insert("logo".to_owned(), TextParam::Text(logo.clone()));
        }
        if !vault.automatic {
            params.insert("asked".to_owned(), TextParam::Number(1.0));
        }
        let code = match payload.kind {
            VaultUseType::Login => NoticeCode::VaultLogin,
            VaultUseType::Card => NoticeCode::VaultCard,
        };
        let Ok(id) = events.append_new(PushEvent::Notice(NoticeEvent {
            id: 0,
            at: now_ms(),
            session_id: Some(session_id.clone()),
            text: text.clone(),
            code: Some(code),
            params: Some(params),
        })) else {
            return;
        };
        if vault.automatic {
            let runtime = state.push_runtime();
            super::messages::spawn_notify(
                runtime.notify(&state),
                &state,
                text,
                id,
                "message",
                session_extra(&session_id),
            );
        }
    });
}

/// Adds to a reopened notice what became of its payment.
pub fn merge_history_payment(
    params: &TextParams,
    payment: Option<&(PaymentResult, Option<String>)>,
) -> TextParams {
    let mut merged = params.clone();
    if let Some((result, reason)) = payment {
        merged.insert(
            "result".to_owned(),
            TextParam::Text(result.as_str().to_owned()),
        );
        if let Some(reason) = reason {
            merged.insert("reason".to_owned(), TextParam::Text(reason.clone()));
        }
    }
    merged
}

/// Marks once what became of the payment told by its notice.
pub fn settled_payment(
    events: &EventStore,
    payment: &str,
    result: PaymentResult,
    reason: Option<&str>,
) -> SettledPayment {
    let Ok(Some(PushEvent::Notice(notice))) = events.by_reference("notice", payment) else {
        return SettledPayment::Missing;
    };
    let matches = notice
        .params
        .as_ref()
        .and_then(|params| param_text(params, "payment"))
        .is_some_and(|value| value == payment);
    if !matches {
        return SettledPayment::Missing;
    }
    if events
        .by_reference("payment", &notice.id.to_string())
        .ok()
        .flatten()
        .is_some()
    {
        return SettledPayment::Already;
    }
    let reason = reason.map(crate::util::logger::redact);
    let event = PaymentEvent {
        id: 0,
        at: now_ms(),
        session_id: notice.session_id.clone(),
        notice_id: notice.id,
        result,
        reason,
    };
    match events.append_new(PushEvent::Payment(event)) {
        Ok(_) => SettledPayment::Marked,
        Err(_) => SettledPayment::Missing,
    }
}
