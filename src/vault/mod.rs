//! The vault: credentials stored sealed, a PIN that unlocks them, and the lockout after wrong
//! attempts.
pub mod approval;
pub mod atomic;
pub mod auto;
pub mod auto_crypto;
pub mod auto_money;
pub mod browser_fill;
pub mod classifier;
pub mod crypto;
pub mod detector;
mod detector_types;
pub mod error;
pub mod file;
pub mod fill;
pub mod fill_parts;
mod fill_plan;
pub mod format;
pub mod inject;
pub mod locate;
mod locate_page;
pub mod lockout;
pub mod paths;
pub mod picture;
pub mod pin;
pub mod snapshot_js;
pub mod state;
pub mod store;
pub mod types;
pub mod validate;
pub mod vault_use;

pub use approval::VaultApproval;
pub use auto::{
    AutoRule, Counted, Payment, SAME_PAYMENT_MS, auto_summary, parse_rule, pays_alone,
    random_payment_id, reserve_payment, set_auto, set_auto_with_params, settle_payment,
};
pub use auto_crypto::{last_digits, open_auto, reseal_credential, seal_auto};
pub use auto_money::largest_shown;
pub use classifier::{
    FIELD_VERDICT_INSTRUCTION, FieldClassifier, FillKind, build_field_verdict_prompt,
    parse_field_verdicts,
};
pub use crypto::{
    Credential, EncryptedField, PIN_MAGIC, PIN_VERIFIER_AAD, SCRYPT_PARAMS, StoredCredential,
    derive_pin_key, derive_pin_key_with, is_pin, open_credential, open_field, open_raw,
    seal_credential, seal_field, seal_raw, vault_key, vault_key_configured,
    vault_key_configured_from_env, vault_key_from_env,
};
pub use detector::{
    DetectedField, DetectedFields, ExpiryPart, FieldFacts, FieldType, RawField, SelectOption,
    classify_field, classify_fields, detect_fields, field_facts, to_detected,
};
pub use error::VaultError;
pub use file::{load_vault, load_vault_file, recover_vault_backup, save_vault};
pub use fill::{
    FillApprovalShown, FillApprover, PlannedField, VaultFillError, VaultFillPlan, fill_credential,
    plan_for_credential, prepare_fill,
};
pub use format::{StoredValue, format_value, match_month_option, match_year_option};
pub use inject::{
    BrowserFiller, FIELD_TIMEOUT_MS, FieldFiller, FillRun, FillStatus, SETTLE_MS, VaultFillOutcome,
    execute_fill, execute_fill_tracked, kept_value, value_for_field,
};
pub use locate::{FieldTarget, FrameSnapshot, LocatedFields, PageSnapshot, locate_fields};
pub use lockout::{
    LoadedPin, LockoutState, PinRecord, VerifiedPin, assert_pin_format, load_pin, read_lockout,
    read_pepper, verify_pin_locked, verify_pin_locked_with, write_lockout, write_pepper, write_pin,
};
pub use paths::{
    auto_key_file, backup_file, icons_file, lockout_file, pepper_file, pin_file, vault_file,
};
pub use picture::{keep_icon, picture_of, site_icon, site_icon_with_homes};
pub use pin::{
    VaultStatus, change_pin, change_pin_at, change_pin_at_with_params, change_pin_with_params,
    create_pin, create_pin_with_params, unlock_vault, unlock_vault_at, unlock_vault_at_with_params,
    unlock_vault_with_params, vault_status, vault_status_at,
};
pub use snapshot_js::SNAPSHOT_FIELDS_JS;
pub use state::{lock_vault, take_pin_entry};
pub use store::{
    VaultAccess, add_credential, change_auto, fill_asks_pin, get_credential, list_credentials,
    logins_for_site, open_vault, opens_alone, remove_credential, require_pin_since,
    require_vault_unlocked, update_credential, update_credential_with, vault_access,
    vault_locked_message,
};
pub use types::{
    AutoUse, AutoValue, CredentialSummary, NewCredential, SettledPayment, Spent, StartedPayment,
};
pub use validate::{
    Expiry, extract_base_domain, invalid_domain, normalize_card_input, normalize_card_input_saved,
    normalize_changes, normalize_login_input, parse_expiry,
};
pub use vault_use::{
    DescribeOptions, Purchase, PurchaseItem, VaultAccount, VaultUse, VaultUseType, describe_use,
    shop_of, validate_purchase,
};
