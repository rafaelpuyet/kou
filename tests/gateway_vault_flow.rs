// Gateway vault flows: approval payload and choice, chat notices, settlement and routes.
#[path = "gateway_support.rs"]
mod support;

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use kou::gateway::push::vault_uses::settled_payment;
use kou::gateway::push::{
    ApprovalOutcome, ApprovalRequest, ApprovalStart, request_approval_with_vault,
};
use kou::gateway::vault as vault_routes;
use kou::vault::crypto::ScryptParams;
use kou::vault::{
    SettledPayment, VaultApproval, create_pin_with_params, keep_icon, site_icon_with_homes,
    unlock_vault_with_params,
};
use kou_protocol::{
    NoticeCode, PaymentResult, Purchase, PushEvent, TextParam, VaultAccount, VaultUse, VaultUseType,
};
use serde_json::{Value, json};
use support::*;

const PIN: &str = "123456";
const TEST_SCRYPT: ScryptParams = ScryptParams {
    n: 1_024,
    r: 8,
    p: 1,
};

fn auth(token: &str) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert("authorization", format!("Bearer {token}").parse().unwrap());
    headers
}

async fn handler_json(response: axum::response::Response) -> (StatusCode, Value) {
    let status = response.status();
    let bytes = http_body_util::BodyExt::collect(response.into_body())
        .await
        .unwrap()
        .to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

fn card_payload(automatic: bool, payment: Option<&str>) -> VaultApproval {
    VaultApproval::new(
        VaultUse {
            kind: VaultUseType::Card,
            site: "example.com".to_owned(),
            receiver: None,
            logo: Some("data:image/png;base64,AA==".to_owned()),
            purpose: None,
            purchase: None,
            accounts: vec![
                VaultAccount {
                    id: "a".to_owned(),
                    title: "Visa".to_owned(),
                    last4: None,
                },
                VaultAccount {
                    id: "b".to_owned(),
                    title: "Other".to_owned(),
                    last4: None,
                },
            ],
        },
        automatic,
        payment.map(str::to_owned),
        false,
    )
}

#[tokio::test]
async fn approvals_carry_vault_choice_tell_use_and_settlement() {
    let rig = new_rig(None, None);
    let dir = rig.dir.path();
    create_pin_with_params(dir, PIN, &TEST_SCRYPT).unwrap();
    let vault = card_payload(false, None);
    let request = ApprovalRequest {
        tool: "vault".to_owned(),
        reason: "card".to_owned(),
        args: Some(json!({"action": "fill"})),
        ..Default::default()
    };
    let ApprovalStart::Pending(handle) =
        request_approval_with_vault(&rig.state, request, Some(vault.clone()), None).unwrap()
    else {
        panic!("a vault use that was not allowed must be asked");
    };
    assert_eq!(handle.event.vault.as_ref().unwrap().accounts.len(), 2);
    let (_, pending) = call(
        rig.state.clone(),
        "GET",
        "/pending?since=0&epoch=test-epoch",
        Some(&rig.token),
        "",
    )
    .await;
    assert_eq!(pending["events"][0]["kind"], "approval");
    assert_eq!(
        pending["events"][0]["vault"]["accounts"][1]["title"],
        "Other"
    );
    assert!(pending["events"][0].get("tool").is_none());
    let request_id = handle.event.request_id.clone();
    let (status, error) = call(
        rig.state.clone(),
        "POST",
        "/answer",
        Some(&rig.token),
        &json!({"requestId": request_id, "side": "once", "credentialId": "x"}).to_string(),
    )
    .await;
    assert_eq!(
        (status, error["code"].as_str()),
        (StatusCode::CONFLICT, Some("credential_unavailable"))
    );
    unlock_vault_with_params(dir, PIN, &TEST_SCRYPT).unwrap();
    let (status, ok) = call(
        rig.state.clone(),
        "POST",
        "/answer",
        Some(&rig.token),
        &json!({"requestId": request_id, "side": "once", "credentialId": "b"}).to_string(),
    )
    .await;
    assert_eq!((status, ok), (StatusCode::OK, json!({"ok": true})));
    assert_eq!(handle.answer.await.unwrap(), ApprovalOutcome::Once);
    assert_eq!(vault.chosen().as_deref(), Some("b"));
    vault.told(Some("b".to_owned()));
    until(|| {
        rig.events.since(0, 50).unwrap().iter().any(|event| {
            matches!(event, PushEvent::Notice(notice)
                if notice.code == Some(NoticeCode::VaultCard)
                    && notice.params.as_ref().and_then(|p| p.get("title")) == Some(&TextParam::Text("Other".to_owned()))
                    && notice.params.as_ref().and_then(|p| p.get("asked")) == Some(&TextParam::Number(1.0)))
        })
    })
    .await;

    let automatic = VaultApproval::new(
        VaultUse {
            kind: VaultUseType::Card,
            site: "example.com".to_owned(),
            receiver: None,
            logo: None,
            purpose: None,
            purchase: Some(Purchase {
                amount: 20.0,
                currency: "USD".to_owned(),
                shop: Some("Lamps".to_owned()),
                site: None,
                recurring: None,
                items: None,
            }),
            accounts: vec![VaultAccount {
                id: "a".to_owned(),
                title: "Visa".to_owned(),
                last4: Some("1111".to_owned()),
            }],
        },
        true,
        Some("p1".to_owned()),
        false,
    );
    let result = request_approval_with_vault(
        &rig.state,
        ApprovalRequest {
            tool: "vault".to_owned(),
            reason: "card".to_owned(),
            args: Some(json!({"action": "fill"})),
            ..Default::default()
        },
        Some(automatic.clone()),
        None,
    )
    .unwrap();
    assert!(matches!(result, ApprovalStart::Automatic));
    automatic.told(Some("a".to_owned()));
    let mut told_id = 0;
    for _ in 0..300 {
        if let Some(PushEvent::Notice(notice)) = rig
            .events
            .since(0, 100)
            .unwrap()
            .into_iter()
            .find(|event| {
                matches!(event, PushEvent::Notice(notice)
                    if notice.params.as_ref().and_then(|p| p.get("payment")) == Some(&TextParam::Text("p1".to_owned())))
            })
        {
            told_id = notice.id;
            assert_eq!(notice.code, Some(NoticeCode::VaultCard));
            let params = notice.params.unwrap();
            assert_eq!(params.get("title"), Some(&TextParam::Text("Visa".to_owned())));
            assert_eq!(params.get("shop"), Some(&TextParam::Text("Lamps".to_owned())));
            assert_eq!(params.get("site"), Some(&TextParam::Text("example.com".to_owned())));
            assert_eq!(params.get("amount"), Some(&TextParam::Number(20.0)));
            assert_eq!(params.get("currency"), Some(&TextParam::Text("USD".to_owned())));
            assert!(!params.contains_key("asked"));
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    assert!(told_id > 0, "the automatic use is told in the chat");
    assert_eq!(
        settled_payment(&rig.events, "p2", PaymentResult::Paid, None),
        SettledPayment::Missing
    );
    assert_eq!(
        settled_payment(
            &rig.events,
            "p1",
            PaymentResult::Rejected,
            Some("Not enough funds")
        ),
        SettledPayment::Marked
    );
    assert_eq!(
        settled_payment(&rig.events, "p1", PaymentResult::Paid, None),
        SettledPayment::Already
    );
    let (_, history) = call(rig.state.clone(), "GET", "/history", Some(&rig.token), "").await;
    let notice = history["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|message| message["id"] == told_id)
        .expect("notice in history");
    assert_eq!(notice["params"]["result"], "rejected");
    assert_eq!(notice["params"]["reason"], "Not enough funds");
    let live: Vec<(i64, PaymentResult)> = rig
        .events
        .since(told_id, 100)
        .unwrap()
        .into_iter()
        .filter_map(|event| match event {
            PushEvent::Payment(payment) => Some((payment.notice_id, payment.result)),
            _ => None,
        })
        .collect();
    assert_eq!(live, vec![(told_id, PaymentResult::Rejected)]);
}

#[tokio::test]
async fn vault_routes_list_update_and_forget_icons() {
    let rig = new_rig(None, None);
    let dir = rig.dir.path().to_path_buf();
    create_pin_with_params(&dir, PIN, &TEST_SCRYPT).unwrap();
    let card_id = kou::vault::add_credential(
        &dir,
        kou::vault::NewCredential::Card {
            title: "Visa".to_owned(),
            number: "4111111111111111".to_owned(),
            cvv: "123".to_owned(),
            month: "5".to_owned(),
            year: "2099".to_owned(),
        },
    )
    .unwrap()
    .id;
    let login_id = kou::vault::add_credential(
        &dir,
        kou::vault::NewCredential::Login {
            title: "Shop".to_owned(),
            identifier: "me".to_owned(),
            domain: "example.com".to_owned(),
            password: "old pass".to_owned(),
        },
    )
    .unwrap()
    .id;
    let site_id = kou::vault::add_credential(
        &dir,
        kou::vault::NewCredential::Login {
            title: "Site".to_owned(),
            identifier: "me".to_owned(),
            domain: "127.0.0.1".to_owned(),
            password: "pass".to_owned(),
        },
    )
    .unwrap()
    .id;
    let (status, listed) = handler_json(
        vault_routes::credentials_list(State(rig.state.clone()), auth(&rig.token)).await,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let cards = listed["credentials"].as_array().unwrap();
    let card = cards.iter().find(|item| item["id"] == card_id).unwrap();
    let login = cards.iter().find(|item| item["id"] == login_id).unwrap();
    assert_eq!(
        (card["last4"].as_str(), card["expiry"].as_str()),
        (Some("1111"), Some("05/99"))
    );
    assert_eq!(
        (login["identifier"].as_str(), login["domain"].as_str()),
        (Some("me"), Some("example.com"))
    );

    let (status, _) = handler_json(
        vault_routes::credentials_auto(
            State(rig.state.clone()),
            auth(&rig.token),
            Bytes::from(json!({"id": card_id, "auto": {"currency":"CLP"}}).to_string()),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "auto takes the PIN");
    let (status, _) = handler_json(
        vault_routes::credentials_update(
            State(rig.state.clone()),
            auth(&rig.token),
            Bytes::from(json!({"id": login_id, "title": "Store"}).to_string()),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "update takes the PIN");
    kou::vault::set_auto_with_params(
        &dir,
        &card_id,
        &json!({"currency":"CLP","perPurchase":30_000,"perMonth":null,"shops":["https://www.shop.example/cart"]}),
        Some(PIN),
        &TEST_SCRYPT,
    )
    .unwrap();
    let (_, listed) = handler_json(
        vault_routes::credentials_list(State(rig.state.clone()), auth(&rig.token)).await,
    )
    .await;
    let card = listed["credentials"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["id"] == card_id)
        .unwrap();
    assert_eq!(card["auto"]["shops"], json!(["shop.example"]));
    assert_eq!(card["auto"]["spent"], json!(0));
    kou::vault::update_credential_with(&dir, &login_id, |saved| {
        kou::vault::normalize_changes(
            saved,
            json!({"title": "Store", "identifier": "you", "password": "", "domain": "https://shop.example.net/in"})
                .as_object()
                .unwrap(),
        )
    })
    .unwrap();
    match kou::vault::get_credential(&dir, &login_id)
        .unwrap()
        .unwrap()
    {
        kou::vault::Credential::Login {
            title,
            identifier,
            domain,
            password,
            ..
        } => {
            assert_eq!(
                (
                    title.as_str(),
                    identifier.as_str(),
                    domain.as_str(),
                    password.as_str()
                ),
                ("Store", "you", "example.net", "old pass")
            );
        }
        _ => panic!("expected a login"),
    }

    keep_icon(&dir, "127.0.0.1", Some("data:image/png;base64,AA=="));
    let (status, _) = handler_json(
        vault_routes::credentials_remove(
            State(rig.state.clone()),
            auth(&rig.token),
            Bytes::from(json!({"id": site_id}).to_string()),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(site_icon_with_homes(&dir, "127.0.0.1", &[]).await.is_none());
}
