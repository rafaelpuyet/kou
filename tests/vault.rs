// The vault: a credential goes in and comes back field by field, each field refuses to open
// under another credential or field name, and the legacy unbound sealing is only read when asked.
use kou::vault::crypto::{ScryptParams, derive_pin_key_with, seal_raw, seal_raw_with_iv};
use kou::vault::{
    Credential, EncryptedField, VaultError, is_pin, open_credential, open_field, open_raw,
    seal_credential, seal_field, vault_key, vault_key_configured, vault_key_from_env,
};

const KEY_HEX: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

fn key() -> [u8; 32] {
    vault_key(KEY_HEX).unwrap()
}

#[test]
fn a_node_sealed_field_opens_with_the_same_plaintext() {
    // Sealed by Node's crypto with key 0123…cdef, IV 000102…0b0d, AAD "vault:cred-1:password".
    let field = EncryptedField {
        iv: "000102030405060708090a0b".to_owned(),
        data: "f237f96f63930f78fbb8ba4400225be478a59700c8081ec90dc309".to_owned(),
    };
    assert_eq!(
        open_raw(&key(), &field, Some("vault:cred-1:password")).unwrap(),
        "s3cret-pass"
    );

    let sealed = seal_raw_with_iv(
        &key(),
        &[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
        "s3cret-pass",
        Some("vault:cred-1:password"),
    );
    assert_eq!(
        sealed, field,
        "Rust seals the same bytes as Node for the same inputs"
    );
}

#[test]
fn a_field_only_opens_under_its_own_credential_and_field_name() {
    let key = key();
    let sealed = seal_field(&key, "cred-1", "password", "hunter2");
    assert_eq!(
        open_field(&key, "cred-1", "password", &sealed, false).unwrap(),
        "hunter2"
    );

    let other_credential = open_field(&key, "cred-2", "password", &sealed, false).unwrap_err();
    assert!(matches!(other_credential, VaultError::AuthenticationFailed));
    let other_field = open_field(&key, "cred-1", "identifier", &sealed, false).unwrap_err();
    assert!(matches!(other_field, VaultError::AuthenticationFailed));

    let wrong_key = vault_key(&"f".repeat(64)).unwrap();
    assert!(open_field(&wrong_key, "cred-1", "password", &sealed, false).is_err());
}

#[test]
fn a_legacy_unbound_sealing_is_only_read_when_allowed() {
    let key = key();
    let legacy = seal_raw(&key, "old-secret", None);
    assert!(matches!(
        open_field(&key, "cred-1", "password", &legacy, false),
        Err(VaultError::AuthenticationFailed)
    ));
    assert_eq!(
        open_field(&key, "cred-1", "password", &legacy, true).unwrap(),
        "old-secret"
    );
}

#[test]
fn a_truncated_blob_is_named_as_truncated_not_as_a_bad_key() {
    let key = key();
    let truncated = EncryptedField {
        iv: "000102030405060708090a0b".to_owned(),
        data: "aabb".to_owned(),
    };
    assert!(matches!(
        open_raw(&key, &truncated, None),
        Err(VaultError::Truncated)
    ));

    let empty = seal_raw_with_iv(&key, &[0u8; 12], "", None);
    assert_eq!(
        open_raw(&key, &empty, None).unwrap(),
        "",
        "an empty string seals to exactly the tag"
    );
    assert_eq!(empty.data.len(), 32, "16 tag bytes in hex");
}

#[test]
fn a_login_and_a_card_round_trip_field_by_field() {
    let key = key();
    let login = Credential::Login {
        id: "cred-1".to_owned(),
        title: "Shop".to_owned(),
        identifier: "person@example.test".to_owned(),
        domain: "shop.example.test".to_owned(),
        password: "hunter2".to_owned(),
        notes: Some("renewal in March".to_owned()),
        auto: None,
    };
    let stored = seal_credential(&login, &key);
    let json = serde_json::to_string(&stored).unwrap();
    assert!(
        !json.contains("hunter2"),
        "the password never travels in the clear"
    );
    assert!(!json.contains("person@example.test"));
    let parsed: kou::vault::StoredCredential = serde_json::from_str(&json).unwrap();
    assert_eq!(open_credential(&parsed, &key, false).unwrap(), login);

    let card = Credential::Card {
        id: "card-1".to_owned(),
        title: "Personal card".to_owned(),
        number: "4111111111111111".to_owned(),
        cvv: "123".to_owned(),
        month: "12".to_owned(),
        year: "2030".to_owned(),
        domain: None,
        notes: None,
        auto: None,
    };
    let stored = seal_credential(&card, &key);
    assert_eq!(open_credential(&stored, &key, false).unwrap(), card);
}

#[test]
fn the_vault_key_is_read_from_the_environment_and_never_guessed() {
    assert!(matches!(vault_key(""), Err(VaultError::KeyNotConfigured)));
    assert!(matches!(
        vault_key("   "),
        Err(VaultError::KeyNotConfigured)
    ));
    assert!(matches!(vault_key("abcd"), Err(VaultError::InvalidKey)));
    assert!(!vault_key_configured("abcd"));
    assert!(vault_key_configured(KEY_HEX));

    // The variable is read on every call, never cached at first use.
    macro_rules! with_key {
        ($value:expr, $body:block) => {{
            let previous = std::env::var("KOU_VAULT_KEY").ok();
            // SAFETY: this test is the only writer of the variable in this process.
            unsafe { std::env::set_var("KOU_VAULT_KEY", $value) };
            let outcome = $body;
            match previous {
                Some(value) => unsafe { std::env::set_var("KOU_VAULT_KEY", value) },
                None => unsafe { std::env::remove_var("KOU_VAULT_KEY") },
            }
            outcome
        }};
    }
    with_key!(KEY_HEX, {
        assert_eq!(vault_key_from_env().unwrap(), key());
    });
    with_key!("", {
        assert!(matches!(
            vault_key_from_env(),
            Err(VaultError::KeyNotConfigured)
        ));
    });
}

#[test]
fn a_pin_derives_the_same_key_as_node_for_the_same_salt_and_pepper() {
    let light = ScryptParams {
        n: 16_384,
        r: 8,
        p: 1,
    };
    let salt = [1u8; 16];
    let pepper = [2u8; 32];

    // Derived by Node's scryptSync("123456", salt || pepper, 32, { N: 16384, r: 8, p: 1 }).
    let from_node = "dc0299e003225905fd4bbdc9315d819396259f42c3d5f0701437038807a82c52";
    let derived = derive_pin_key_with("123456", &salt, &pepper, &light).unwrap();
    assert_eq!(
        derived
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>(),
        from_node
    );

    let second = derive_pin_key_with("123456", &salt, &pepper, &light).unwrap();
    assert_eq!(derived, second);
    let other_pin = derive_pin_key_with("654321", &salt, &pepper, &light).unwrap();
    assert_ne!(derived, other_pin);
    let other_pepper = derive_pin_key_with("123456", &salt, &[3u8; 32], &light).unwrap();
    assert_ne!(derived, other_pepper);

    assert!(is_pin("123456"));
    assert!(!is_pin("12345"));
    assert!(!is_pin("12345a"));
}
