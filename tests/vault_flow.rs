// Vault flows: card checks, automatic rules and their ledger, and page amounts.
use std::fs;

use kou::vault::auto::{Payment, pays_alone, reserve_payment, settle_payment};
use kou::vault::crypto::ScryptParams;
use kou::vault::{
    Credential, FieldType, NewCredential, add_credential, auto_summary, change_pin_with_params,
    create_pin_with_params, get_credential, largest_shown, last_digits, load_vault, lock_vault,
    normalize_card_input, normalize_changes, opens_alone, set_auto_with_params,
    unlock_vault_with_params, vault_file,
};
use kou_protocol::{card_expired, parse_card_expiry, valid_card_number};
use serde_json::{Value, json};
use tempfile::tempdir;

const PIN: &str = "123456";
const TEST_SCRYPT: ScryptParams = ScryptParams {
    n: 1_024,
    r: 8,
    p: 1,
};

fn card_credential(title: &str, number: &str, month: &str, year: &str) -> NewCredential {
    NewCredential::Card {
        title: title.to_owned(),
        number: number.to_owned(),
        cvv: "123".to_owned(),
        month: month.to_owned(),
        year: year.to_owned(),
    }
}

#[test]
fn cards_are_checked_as_typed_and_old_saved_cards_are_not_questioned() {
    assert!(valid_card_number("4111 1111 1111 1111"));
    assert!(!valid_card_number("4111 1111 1111 1112"));
    assert!(!valid_card_number("4111"));
    assert!(!valid_card_number("000000000000"));
    let expiry = parse_card_expiry("06/27").unwrap();
    assert_eq!((expiry.month, expiry.year), (6, 2027));
    assert!(parse_card_expiry("13/99").is_none());
    assert_eq!(last_digits("4111 1111 1111 1234"), "1234");
    let deadline = chrono::NaiveDate::from_ymd_opt(2027, 7, 2)
        .unwrap()
        .and_hms_opt(0, 0, 0)
        .unwrap()
        .and_utc()
        .timestamp_millis();
    assert!(!card_expired(expiry, deadline - 1));
    assert!(card_expired(expiry, deadline));

    let valid = json!({
        "title": "Visa", "number": "4111 1111 1111 1111", "expiry": "05/99", "cvv": "123"
    });
    let valid = valid.as_object().unwrap();
    let normalized = normalize_card_input(valid).unwrap();
    assert!(
        matches!(normalized, NewCredential::Card { number, .. } if number == "4111111111111111")
    );
    for wrong in [
        json!({"title":"Visa","number":"4111 1111 1111 1112","expiry":"05/99","cvv":"123"}),
        json!({"title":"Visa","number":"4111","expiry":"05/99","cvv":"123"}),
        json!({"title":"Visa","number":"4111111111111111","expiry":"05/20","cvv":"123"}),
        json!({"title":"Visa","number":"4111111111111111","expiry":"13/99","cvv":"123"}),
    ] {
        assert!(
            normalize_card_input(wrong.as_object().unwrap()).is_err(),
            "{wrong}"
        );
    }

    let old = Credential::Card {
        id: "old".to_owned(),
        title: "Old".to_owned(),
        number: "4111111111111112".to_owned(),
        cvv: "123".to_owned(),
        month: "5".to_owned(),
        year: "2020".to_owned(),
        domain: None,
        notes: None,
        auto: None,
    };
    assert!(normalize_changes(&old, json!({"expiry": "05/20"}).as_object().unwrap()).is_ok());
    assert!(
        normalize_changes(&old, json!({"expiry": "06/20"}).as_object().unwrap()).is_err(),
        "another expired date is still refused"
    );
    assert!(normalize_changes(&old, json!({"title": "Older"}).as_object().unwrap()).is_ok());
}

#[test]
fn automatic_use_keeps_its_ledger_and_opens_without_the_pin() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    create_pin_with_params(root, PIN, &TEST_SCRYPT).unwrap();
    let card = add_credential(
        root,
        card_credential("Card", "4111111111111111", "6", "2027"),
    )
    .unwrap()
    .id;
    let other = add_credential(
        root,
        card_credential("Other", "4111111111111111", "6", "2027"),
    )
    .unwrap()
    .id;
    let mut saved: Value =
        serde_json::from_str(&fs::read_to_string(vault_file(root)).unwrap()).unwrap();
    for item in saved.as_array_mut().unwrap() {
        item.as_object_mut().unwrap().remove("last4");
    }
    fs::write(vault_file(root), saved.to_string()).unwrap();
    lock_vault(root);
    unlock_vault_with_params(root, PIN, &TEST_SCRYPT).unwrap();
    assert_eq!(load_vault(root).unwrap()[0].last4(), Some("1111"));
    assert!(!kou::vault::backup_file(root).exists());

    let rule = json!({
        "currency": "CLP", "perPurchase": 80_000, "perMonth": 160_000,
        "shops": ["https://www.shop.example/cart"]
    });
    assert_eq!(
        set_auto_with_params(root, &card, &rule, Some("654321"), &TEST_SCRYPT)
            .unwrap_err()
            .code(),
        "wrong_pin"
    );
    assert!(
        set_auto_with_params(
            root,
            &card,
            &json!({"currency":"CLP","perPurchase":null,"perMonth":null,"shops":null}),
            Some(PIN),
            &TEST_SCRYPT
        )
        .is_err(),
        "any shop needs a limit"
    );
    set_auto_with_params(root, &card, &rule, Some(PIN), &TEST_SCRYPT).unwrap();
    let credential = get_credential(root, &card).unwrap().unwrap();
    assert_eq!(
        auto_summary(credential.auto().unwrap()),
        json!({
            "currency": "CLP", "perPurchase": 80_000, "perMonth": 160_000,
            "shops": ["shop.example"], "spent": 0
        })
    );
    assert!(
        !fs::read_to_string(vault_file(root))
            .unwrap()
            .contains("perPurchase")
    );
    change_pin_with_params(root, PIN, "654321", &TEST_SCRYPT).unwrap();
    change_pin_with_params(root, "654321", PIN, &TEST_SCRYPT).unwrap();
    lock_vault(root);
    assert!(opens_alone(root, &load_vault(root).unwrap()[0]));
    let opened = get_credential(root, &card).unwrap().unwrap();
    assert!(opened.auto().is_some());
    assert_eq!(
        get_credential(root, &other).unwrap_err().code(),
        "vault_locked"
    );

    let purchase = |currency: &str, recurring: Option<&str>| kou_protocol::Purchase {
        amount: 74_970.0,
        currency: currency.to_owned(),
        shop: None,
        site: None,
        recurring: recurring.map(str::to_owned),
        items: None,
    };
    let payment = Payment {
        purchase: purchase("CLP", None),
        shop: "shop.example".to_owned(),
        path: vec!["shop.example".to_owned()],
        parts: vec![
            FieldType::CardNumber,
            FieldType::CardExpiry,
            FieldType::CardCvv,
        ],
    };
    let now = kou::vault::state::now_ms();
    let auto = opened.auto().unwrap();
    assert_eq!(
        pays_alone(Some(auto), &payment, Some(74_970.0), now),
        Some(74_970.0)
    );
    assert_eq!(pays_alone(Some(auto), &payment, Some(99_990.0), now), None);
    let recurring = Payment {
        purchase: purchase("CLP", Some("every month")),
        ..payment.clone()
    };
    assert_eq!(
        pays_alone(Some(auto), &recurring, Some(74_970.0), now),
        None
    );
    let foreign = Payment {
        purchase: purchase("USD", None),
        ..payment.clone()
    };
    assert_eq!(pays_alone(Some(auto), &foreign, Some(74_970.0), now), None);

    let counted = reserve_payment(root, &card, &payment, 74_970.0, now)
        .unwrap()
        .expect("first step fits");
    settle_payment(
        root,
        &card,
        &counted,
        Some(vec!["card-expiry".into(), "card-cvv".into()]),
    )
    .unwrap();
    let second = Payment {
        parts: vec![FieldType::CardCvv],
        ..payment.clone()
    };
    let opened = get_credential(root, &card).unwrap().unwrap();
    assert_eq!(
        pays_alone(opened.auto(), &second, Some(74_970.0), now),
        Some(74_970.0)
    );
    let counted = reserve_payment(root, &card, &second, 74_970.0, now)
        .unwrap()
        .expect("the next step fits");
    assert!(counted.before.is_some());
    settle_payment(root, &card, &counted, None).unwrap();
    let spent = get_credential(root, &card).unwrap().unwrap();
    assert_eq!(spent.auto().unwrap().spent.as_ref().unwrap().len(), 1);
    assert!(
        reserve_payment(root, &card, &payment, 74_970.0, now)
            .unwrap()
            .is_some()
    );
    assert!(
        reserve_payment(root, &card, &payment, 74_970.0, now)
            .unwrap()
            .is_none()
    );
    let summary = auto_summary(
        get_credential(root, &card)
            .unwrap()
            .unwrap()
            .auto()
            .unwrap(),
    );
    assert_eq!(summary["spent"], json!(149_940));

    set_auto_with_params(root, &card, &Value::Null, None, &TEST_SCRYPT).unwrap();
    assert!(
        !fs::read_to_string(vault_file(root))
            .unwrap()
            .contains("\"auto\"")
    );
    assert!(get_credential(root, &card).is_err());
}

#[test]
fn prices_are_read_with_currency_rules() {
    for (text, amount, currency) in [
        ("Total: $74.970", 74_970.0, "CLP"),
        ("Total 1.234,50 €", 1_234.5, "EUR"),
        ("Now USD 1,234.50", 1_234.5, "USD"),
        ("Items $4\nTotal $9.90", 9.9, "USD"),
        ("Total $45.000 CLP. RUT 12.345.678-9", 45_000.0, "CLP"),
        ("Total $74.970, before $99.990", 74_970.0, "CLP"),
        ("Lamp\t2\t$900", 2.0, "USD"),
        ("Now $50, then 74.990", 50.0, "USD"),
        ("Total 74.970", 74_970.0, "CLP"),
    ] {
        assert!(
            largest_shown(text, amount, currency).is_some(),
            "{text} ({currency})"
        );
    }
    assert_eq!(
        largest_shown("Total $74.970, before $99.990", 74_970.0, "CLP"),
        Some(99_990.0)
    );
    for (text, amount, currency) in [
        ("Total $50.00", 50.0, "CLP"),
        ("Total US$50", 50.0, "CLP"),
        ("Total $50 USD", 50.0, "CLP"),
        ("Total €50 or $50", 50.0, "USD"),
        ("", 50.0, "USD"),
        ("Total $74 970", 74.0, "CLP"),
        ("Total $50", 50.0, "EUR"),
        ("Total $3.990", 5_000.0, "CLP"),
    ] {
        assert_eq!(
            largest_shown(text, amount, currency),
            None,
            "{text} ({currency})"
        );
    }
}
