// Vault flows: sealed credentials on disk, metadata-only lists, PIN lifecycle with lockout,
// legacy migration through backups, and corrupt files that are refused without being rewritten.
use std::fs;
use std::sync::Mutex;

use kou::vault::crypto::ScryptParams;
use kou::vault::{
    Credential, NewCredential, SCRYPT_PARAMS, add_credential, backup_file, change_pin_with_params,
    create_pin, create_pin_with_params, get_credential, list_credentials, load_vault, lock_vault,
    lockout_file, pepper_file, pin_file, remove_credential, require_vault_unlocked, seal_raw,
    unlock_vault_at_with_params, unlock_vault_with_params, update_credential, vault_access,
    vault_file, vault_key, vault_status, vault_status_at,
};
use serde_json::json;
use tempfile::tempdir;

const KEY_HEX: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const TEST_SCRYPT: ScryptParams = ScryptParams {
    n: 1_024,
    r: 8,
    p: 1,
};
static SERIAL: Mutex<()> = Mutex::new(());

struct EnvGuard {
    previous: Option<String>,
}

impl EnvGuard {
    fn capture() -> Self {
        Self {
            previous: std::env::var("KOU_VAULT_KEY").ok(),
        }
    }

    fn set(&self, value: Option<&str>) {
        // SAFETY: tests in this file hold SERIAL, so only one thread touches the variable.
        unsafe {
            match value {
                Some(value) => std::env::set_var("KOU_VAULT_KEY", value),
                None => std::env::remove_var("KOU_VAULT_KEY"),
            }
        }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        // SAFETY: same serialized access as set().
        unsafe {
            match &self.previous {
                Some(value) => std::env::set_var("KOU_VAULT_KEY", value),
                None => std::env::remove_var("KOU_VAULT_KEY"),
            }
        }
    }
}

fn login(title: &str, password: &str) -> NewCredential {
    NewCredential::Login {
        title: title.to_owned(),
        identifier: "me@example.com".to_owned(),
        domain: "example.com".to_owned(),
        password: password.to_owned(),
    }
}

fn card() -> NewCredential {
    NewCredential::Card {
        title: "Personal card".to_owned(),
        number: "4111111111111111".to_owned(),
        cvv: "987".to_owned(),
        month: "6".to_owned(),
        year: "2027".to_owned(),
    }
}

fn login_password(credential: Credential) -> String {
    match credential {
        Credential::Login { password, .. } => password,
        Credential::Card { .. } => panic!("expected a login"),
    }
}

#[test]
fn credentials_seal_on_disk_and_crud_only_exposes_metadata() {
    let _serial = SERIAL
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let env = EnvGuard::capture();
    env.set(Some(KEY_HEX));
    let dir = tempdir().unwrap();
    let root = dir.path();

    let saved = add_credential(root, login("Personal", "s3cret")).unwrap();
    let saved_card = add_credential(root, card()).unwrap();
    assert_ne!(saved.id, saved_card.id);
    assert_eq!(
        (saved.title.as_str(), saved.kind.as_str()),
        ("Personal", "login")
    );
    assert_eq!(saved.id.len(), 36);

    assert_eq!(
        get_credential(root, &saved.id).unwrap().unwrap(),
        Credential::Login {
            id: saved.id.clone(),
            title: "Personal".to_owned(),
            identifier: "me@example.com".to_owned(),
            domain: "example.com".to_owned(),
            password: "s3cret".to_owned(),
            notes: None,
            auto: None,
        }
    );
    assert_eq!(
        get_credential(root, &saved_card.id).unwrap().unwrap(),
        Credential::Card {
            id: saved_card.id.clone(),
            title: "Personal card".to_owned(),
            number: "4111111111111111".to_owned(),
            cvv: "987".to_owned(),
            month: "6".to_owned(),
            year: "2027".to_owned(),
            domain: None,
            notes: None,
            auto: None,
        }
    );

    let raw = fs::read_to_string(vault_file(root)).unwrap();
    for secret in [
        "me@example.com",
        "example.com",
        "s3cret",
        "4111111111111111",
    ] {
        assert!(!raw.contains(secret), "{secret} stayed in cleartext");
    }
    // A short numeric secret is checked on the stored shape: random hex could contain "987".
    let stored: serde_json::Value = serde_json::from_str(&raw).unwrap();
    let card_entry = stored
        .as_array()
        .or_else(|| {
            stored
                .get("credentials")
                .and_then(serde_json::Value::as_array)
        })
        .unwrap()
        .iter()
        .find(|entry| entry.get("type").and_then(serde_json::Value::as_str) == Some("card"))
        .unwrap();
    assert!(
        card_entry["cvv"].is_object(),
        "the cvv is sealed, not a plain value"
    );
    assert!(card_entry["cvv"].get("iv").is_some() && card_entry["cvv"].get("data").is_some());

    let listed = list_credentials(root).unwrap();
    assert_eq!(listed.len(), 2);
    let list_json = serde_json::to_string(&listed).unwrap();
    for hidden in [
        "me@example.com",
        "s3cret",
        "iv",
        "data",
        "password",
        "identifier",
    ] {
        assert!(!list_json.contains(hidden), "list exposed {hidden}");
    }

    let updated = update_credential(root, &saved.id, login("Renamed", "new-secret"))
        .unwrap()
        .unwrap();
    assert_eq!(updated.id, saved.id);
    assert_eq!(updated.title, "Renamed");
    assert!(
        update_credential(root, "missing", login("None", "none"))
            .unwrap()
            .is_none()
    );
    assert_eq!(
        login_password(get_credential(root, &saved.id).unwrap().unwrap()),
        "new-secret"
    );

    assert!(remove_credential(root, &saved.id).unwrap());
    assert!(!remove_credential(root, &saved.id).unwrap());
    assert!(get_credential(root, &saved.id).unwrap().is_none());
    assert_eq!(list_credentials(root).unwrap(), vec![saved_card]);
    assert_eq!(load_vault(root).unwrap().len(), 1);
}

#[test]
fn pin_lifecycle_unlocks_changes_and_persists_across_reloads() {
    let _serial = SERIAL
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let env = EnvGuard::capture();
    env.set(None);
    let dir = tempdir().unwrap();
    let root = dir.path();
    assert_eq!(
        (SCRYPT_PARAMS.n, SCRYPT_PARAMS.r, SCRYPT_PARAMS.p),
        (131_072, 8, 1)
    );

    let initial = vault_status(root).unwrap();
    assert!(!initial.has_pin && !initial.unlocked && !initial.locked && !initial.legacy);
    assert_eq!(
        vault_access(root).unwrap().message(),
        Some("vault locked — set a PIN in Settings")
    );
    assert_eq!(
        require_vault_unlocked(root).unwrap_err().code(),
        "vault_pin_not_set"
    );

    let invalid = create_pin(root, "12345").unwrap_err();
    assert_eq!(
        (invalid.status(), invalid.code()),
        (400, "invalid_pin_format")
    );
    let created = create_pin_with_params(root, "123456", &TEST_SCRYPT).unwrap();
    assert!(created.has_pin && created.unlocked && !created.locked && !created.legacy);

    let saved = add_credential(root, login("Personal", "s3cret")).unwrap();
    assert_eq!(
        login_password(get_credential(root, &saved.id).unwrap().unwrap()),
        "s3cret"
    );

    lock_vault(root);
    let locked = vault_status(root).unwrap();
    assert!(locked.has_pin && !locked.unlocked && locked.locked);
    let err = get_credential(root, &saved.id).unwrap_err();
    assert_eq!((err.status(), err.code()), (423, "vault_locked"));
    assert_eq!(list_credentials(root).unwrap()[0].title, "Personal");

    let wrong = unlock_vault_with_params(root, "654321", &TEST_SCRYPT).unwrap_err();
    assert_eq!((wrong.status(), wrong.code()), (403, "wrong_pin"));
    let unlocked = unlock_vault_with_params(root, "123456", &TEST_SCRYPT).unwrap();
    assert!(unlocked.unlocked);
    assert_eq!(
        login_password(get_credential(root, &saved.id).unwrap().unwrap()),
        "s3cret"
    );

    let changed = change_pin_with_params(root, "123456", "999999", &TEST_SCRYPT).unwrap();
    assert!(changed.unlocked);
    assert!(!backup_file(root).exists());
    assert!(lockout_file(root).exists());
    let pin_raw = fs::read_to_string(pin_file(root)).unwrap();
    assert!(!pin_raw.contains("123456") && !pin_raw.contains("999999"));

    lock_vault(root);
    assert_eq!(
        unlock_vault_with_params(root, "123456", &TEST_SCRYPT)
            .unwrap_err()
            .code(),
        "wrong_pin"
    );
    assert!(
        unlock_vault_with_params(root, "999999", &TEST_SCRYPT)
            .unwrap()
            .unlocked
    );
    assert_eq!(
        login_password(get_credential(root, &saved.id).unwrap().unwrap()),
        "s3cret"
    );
    assert_eq!(
        fs::read_to_string(pepper_file(root)).unwrap().trim().len(),
        44
    );
    assert!(
        !fs::read_to_string(vault_file(root))
            .unwrap()
            .contains("s3cret")
    );

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for path in [
            vault_file(root),
            pin_file(root),
            pepper_file(root),
            lockout_file(root),
        ] {
            let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "{} is private", path.display());
        }
    }
}

#[test]
fn lockout_persists_increasing_delays_and_resets_on_success() {
    let _serial = SERIAL
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let env = EnvGuard::capture();
    env.set(None);
    let dir = tempdir().unwrap();
    let root = dir.path();
    create_pin_with_params(root, "123456", &TEST_SCRYPT).unwrap();
    lock_vault(root);
    let t = 1_800_000_000_000u64;

    for _ in 0..4 {
        let err = unlock_vault_at_with_params(root, "000000", t, &TEST_SCRYPT).unwrap_err();
        assert_eq!((err.status(), err.code()), (403, "wrong_pin"));
    }
    let locked = unlock_vault_at_with_params(root, "000000", t, &TEST_SCRYPT).unwrap_err();
    assert_eq!((locked.status(), locked.code()), (429, "locked_out"));
    assert_eq!(locked.retry_after_seconds(), Some(5));
    assert_eq!(locked.lockout_until(), Some(t + 5_000));

    let persisted: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(lockout_file(root)).unwrap()).unwrap();
    assert_eq!(persisted, json!({"failures": 5, "lockedUntil": t + 5_000}));

    let blocked = unlock_vault_at_with_params(root, "123456", t + 1_000, &TEST_SCRYPT).unwrap_err();
    assert_eq!((blocked.status(), blocked.code()), (429, "locked_out"));
    assert_eq!(
        vault_status_at(root, t + 1_000)
            .unwrap()
            .retry_after_seconds,
        4
    );

    let second = unlock_vault_at_with_params(root, "000000", t + 5_000, &TEST_SCRYPT).unwrap_err();
    assert_eq!((second.status(), second.code()), (429, "locked_out"));
    assert_eq!(second.retry_after_seconds(), Some(30));
    assert_eq!(second.lockout_until(), Some(t + 35_000));

    let ok = unlock_vault_at_with_params(root, "123456", t + 35_000, &TEST_SCRYPT).unwrap();
    assert!(ok.unlocked);
    assert_eq!((ok.lockout_until, ok.retry_after_seconds), (None, 0));
    let reset: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(lockout_file(root)).unwrap()).unwrap();
    assert_eq!(reset, json!({"failures": 0, "lockedUntil": 0}));
}

#[test]
fn legacy_vault_migrates_with_backup_and_corrupt_files_are_never_overwritten() {
    let _serial = SERIAL
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let env = EnvGuard::capture();
    env.set(Some(KEY_HEX));
    let dir = tempdir().unwrap();
    let root = dir.path();
    fs::create_dir_all(root.join("vault")).unwrap();
    let key = vault_key(KEY_HEX).unwrap();
    let legacy = serde_json::to_string_pretty(&json!([{
        "id": "old-1",
        "title": "Old",
        "type": "login",
        "identifier": seal_raw(&key, "me@example.com", None),
        "domain": seal_raw(&key, "example.com", None),
        "password": seal_raw(&key, "old-secret", None),
    }]))
    .unwrap();
    fs::write(vault_file(root), &legacy).unwrap();
    assert_eq!(
        login_password(get_credential(root, "old-1").unwrap().unwrap()),
        "old-secret"
    );

    fs::write(vault_file(root), "{not json").unwrap();
    assert_eq!(
        load_vault(root).unwrap_err().to_string(),
        "vault corrupted: invalid JSON"
    );
    assert_eq!(
        remove_credential(root, "old-1").unwrap_err().code(),
        "vault_corrupt"
    );
    assert_eq!(fs::read_to_string(vault_file(root)).unwrap(), "{not json");
    fs::write(vault_file(root), &legacy).unwrap();

    let missing_field = json!([{
        "id": "broken", "title": "Broken", "type": "login",
        "identifier": seal_raw(&key, "me@example.com", None),
        "domain": seal_raw(&key, "example.com", None),
    }]);
    fs::write(
        vault_file(root),
        serde_json::to_string(&missing_field).unwrap(),
    )
    .unwrap();
    assert!(
        load_vault(root)
            .unwrap_err()
            .to_string()
            .contains("1 invalid credential entry at index 0")
    );
    fs::write(vault_file(root), &legacy).unwrap();

    // A directory where pin.json belongs makes the final write fail after re-sealing: roll back.
    fs::create_dir_all(pin_file(root)).unwrap();
    assert!(create_pin_with_params(root, "123456", &TEST_SCRYPT).is_err());
    assert_eq!(fs::read_to_string(vault_file(root)).unwrap(), legacy);
    assert!(!backup_file(root).exists());
    assert!(!pepper_file(root).exists());
    fs::remove_dir_all(pin_file(root)).unwrap();

    // A crash after re-sealing left a backup under the old key: the backup restores and migrates.
    fs::write(backup_file(root), &legacy).unwrap();
    let lost = seal_raw(&[7u8; 32], "lost", None);
    let cut: Vec<serde_json::Value> = serde_json::from_str(&legacy).unwrap();
    let mut item = cut[0].clone();
    item["identifier"] = json!(lost.clone());
    item["domain"] = json!(lost.clone());
    item["password"] = json!(lost);
    fs::write(
        vault_file(root),
        serde_json::to_string(&json!([item])).unwrap(),
    )
    .unwrap();

    let migrated = create_pin_with_params(root, "123456", &TEST_SCRYPT).unwrap();
    assert!(migrated.has_pin && migrated.unlocked && !migrated.legacy);
    assert!(!backup_file(root).exists());
    assert_eq!(
        login_password(get_credential(root, "old-1").unwrap().unwrap()),
        "old-secret"
    );
    assert!(
        !fs::read_to_string(vault_file(root))
            .unwrap()
            .contains("old-secret")
    );

    lock_vault(root);
    assert_eq!(
        get_credential(root, "old-1").unwrap_err().code(),
        "vault_locked"
    );
    assert_eq!(
        unlock_vault_with_params(root, "654321", &TEST_SCRYPT)
            .unwrap_err()
            .code(),
        "wrong_pin"
    );
    assert!(
        unlock_vault_with_params(root, "123456", &TEST_SCRYPT)
            .unwrap()
            .unlocked
    );
    assert_eq!(
        login_password(get_credential(root, "old-1").unwrap().unwrap()),
        "old-secret"
    );
}
