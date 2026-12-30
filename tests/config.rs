// Configuration: a legacy file migrates to named model profiles with a `.bak` copy, an invalid
// value falls back to its own default without aborting boot, and environment overrides win.
use std::fs;

use kou::config::load_config;
use kou::config::model_profiles::{DEFAULT_MODEL_PROFILE_ID, model_ref_for};
use serde_json::json;
use tempfile::TempDir;

fn write_config(dir: &std::path::Path, value: serde_json::Value) {
    fs::write(
        dir.join("kou.config.json"),
        serde_json::to_string_pretty(&value).unwrap(),
    )
    .unwrap();
}

#[test]
fn a_missing_file_boots_on_the_shipped_defaults() {
    let dir = TempDir::new().unwrap();
    let config = load_config(dir.path()).unwrap();
    assert_eq!(config.data_dir, "./data");
    assert_eq!(config.memory_dir, "memory");
    assert_eq!(config.compaction_threshold, 0.8);
    assert_eq!(config.voice.provider, "phonon");
    let default = config.model_profiles.get(DEFAULT_MODEL_PROFILE_ID).unwrap();
    assert_eq!(default.name, "Default");
    assert_eq!(default.primary.model, "");
}

#[test]
fn an_invalid_value_falls_back_to_its_default_and_the_rest_still_applies() {
    let dir = TempDir::new().unwrap();
    write_config(
        dir.path(),
        json!({
            "dataDir": "./state",
            "compactionThreshold": 9,
            "memory": { "userCharLimit": 900, "memoryCharLimit": -4 },
            "embeddings": { "provider": "nowhere" },
            "unknownKey": true
        }),
    );
    let config = load_config(dir.path()).unwrap();
    assert_eq!(config.data_dir, "./state");
    assert_eq!(config.compaction_threshold, 0.8, "out of range falls back");
    assert_eq!(config.memory.user_char_limit, 900);
    assert_eq!(config.memory.memory_char_limit, 2200, "invalid falls back");
    assert_eq!(
        config.embeddings.provider,
        kou::config::EmbeddingProvider::Auto
    );
}

#[test]
fn a_non_object_config_aborts_boot() {
    let dir = TempDir::new().unwrap();
    fs::write(dir.path().join("kou.config.json"), "[1, 2]").unwrap();
    assert!(load_config(dir.path()).is_err());
}

#[test]
fn model_profiles_normalize_to_canonical_targets_and_the_default_always_exists() {
    let dir = TempDir::new().unwrap();
    write_config(
        dir.path(),
        json!({
            "modelProfiles": {
                "default": {
                    "name": "",
                    "primary": { "provider": "openai", "model": "openai/gpt-5", "reasoning": "High" },
                    "fallback": "openai/gpt-5-mini"
                },
                "work": { "model": "openai/o4" }
            }
        }),
    );
    let config = load_config(dir.path()).unwrap();
    let default = config.model_profiles.get("default").unwrap();
    assert_eq!(default.name, "Default");
    assert_eq!(default.primary.provider, "openai");
    assert_eq!(
        default.primary.model, "gpt-5",
        "the provider prefix is not repeated"
    );
    assert_eq!(default.primary.reasoning, "high");
    let fallback = default.fallback.as_ref().unwrap();
    assert_eq!(fallback.provider, "", "a bare string carries no provider");
    assert_eq!(
        model_ref_for(fallback),
        "openai/gpt-5-mini",
        "the id stays as written"
    );
    let work = config.model_profiles.get("work").unwrap();
    assert_eq!(work.name, "work", "a profile without a name shows its id");
    assert_eq!(
        model_ref_for(&work.primary),
        "openai/o4",
        "a legacy id stays whole until a provider names it"
    );
}

#[test]
fn disk_reaches_the_disk_directory_through_the_data_dir_setting() {
    let dir = TempDir::new().unwrap();
    write_config(dir.path(), json!({ "dataDir": "state" }));
    let config = load_config(dir.path()).unwrap();
    let data_dir = kou::config::ensure_data_dirs(&config, dir.path()).unwrap();
    assert!(data_dir.join("tools").is_dir());
}

#[test]
fn permissions_keep_valid_rules_and_drop_invalid_ones() {
    let dir = TempDir::new().unwrap();
    write_config(
        dir.path(),
        json!({
            "permissions": {
                "tools": { "shell": "ask", "browser": { "*": "deny", "navigate": "auto" }, "bad": "sometimes" },
                "exec": { "ask": ["rm *"], "deny": ["curl *"] }
            }
        }),
    );
    let config = load_config(dir.path()).unwrap();
    assert!(config.permissions.tools.contains_key("shell"));
    assert!(config.permissions.tools.contains_key("browser"));
    assert!(!config.permissions.tools.contains_key("bad"));
    assert_eq!(config.permissions.exec.deny, vec!["curl *".to_owned()]);
}

fn empty_env(_: &str) -> Option<String> {
    None
}

#[test]
fn legacy_model_config_migrates_into_named_profiles_with_backup_and_is_idempotent() {
    use kou::config::load_config_with_env;

    let dir = TempDir::new().unwrap();
    write_config(
        dir.path(),
        json!({
            "model": "oc-go/deepseek-v4.1-flash",
            "provider": { "name": "oc-go", "baseURL": "https://example.test/v1", "apiKey": "sk-secret" },
            "profile": "default",
            "profiles": { "default": { "model": "ignored/model" } },
            "dataDir": "./data",
            "modelProfiles": {
                "deep": { "model": "openai/gpt-5", "fallback": "openai/gpt-5-mini" }
            },
            "compactionThreshold": 0.7
        }),
    );
    let data = dir.path().join("data");
    fs::create_dir_all(&data).unwrap();
    fs::write(
        data.join("model.json"),
        r#"{"model":"oc-go/deepseek-v4.1-flash","reasoning":"high"}"#,
    )
    .unwrap();
    fs::write(
        data.join("fallback.json"),
        r#"{"model":"openai/gpt-5-mini","reasoning":"low"}"#,
    )
    .unwrap();

    let config = load_config_with_env(dir.path(), empty_env).unwrap();
    let default = config.model_profiles.get(DEFAULT_MODEL_PROFILE_ID).unwrap();
    assert_eq!(default.name, "Default");
    assert_eq!(default.primary.provider, "oc-go");
    assert_eq!(default.primary.model, "deepseek-v4.1-flash");
    assert_eq!(default.primary.reasoning, "high");
    assert_eq!(default.primary.context_window, None);
    let fallback = default.fallback.as_ref().unwrap();
    assert_eq!(fallback.provider, "openai");
    assert_eq!(fallback.model, "gpt-5-mini");
    assert_eq!(fallback.reasoning, "low");
    assert_eq!(fallback.context_window, None);
    let deep = config.model_profiles.get("deep").unwrap();
    assert_eq!(deep.primary.provider, "openai");
    assert_eq!(deep.primary.model, "gpt-5");
    assert_eq!(deep.primary.reasoning, "provider-default");
    assert_eq!(
        deep.fallback
            .as_ref()
            .map(|target| target.provider.as_str()),
        Some("openai")
    );

    let stored_text = fs::read_to_string(dir.path().join("kou.config.json")).unwrap();
    let stored: serde_json::Value = serde_json::from_str(&stored_text).unwrap();
    for legacy in ["model", "provider", "profile", "profiles"] {
        assert!(
            stored.get(legacy).is_none(),
            "legacy global key {legacy} is removed"
        );
    }
    assert!(!stored_text.contains("sk-secret"));
    let backup = fs::read_to_string(dir.path().join("kou.config.json.bak")).unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&backup).unwrap()["model"],
        "oc-go/deepseek-v4.1-flash"
    );

    let stored_profiles = stored["modelProfiles"].clone();
    let second = load_config_with_env(dir.path(), empty_env).unwrap();
    assert_eq!(
        second
            .model_profiles
            .get(DEFAULT_MODEL_PROFILE_ID)
            .unwrap()
            .primary
            .model,
        "deepseek-v4.1-flash"
    );
    let stored_again: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(dir.path().join("kou.config.json")).unwrap())
            .unwrap();
    assert_eq!(stored_again["modelProfiles"], stored_profiles);
    assert_eq!(
        fs::read_to_string(dir.path().join("kou.config.json.bak")).unwrap(),
        backup,
        "a second boot does not rewrite the migrated file or its backup"
    );
}

#[test]
fn legacy_env_model_and_fallback_migrate_on_boot() {
    use kou::config::load_config_with_env;

    let dir = TempDir::new().unwrap();
    write_config(
        dir.path(),
        json!({ "model": "config/ignored", "dataDir": "state" }),
    );
    let env = |name: &str| match name {
        "MODEL" => Some("oc-go/model-env".to_owned()),
        "PROVIDER" => Some("oc-go".to_owned()),
        "FALLBACK_MODEL" => Some("openai/gpt-5-mini".to_owned()),
        _ => None,
    };
    let config = load_config_with_env(dir.path(), env).unwrap();
    let default = config.model_profiles.get(DEFAULT_MODEL_PROFILE_ID).unwrap();
    assert_eq!(default.primary.provider, "oc-go");
    assert_eq!(default.primary.model, "model-env");
    let fallback = default.fallback.as_ref().unwrap();
    assert_eq!(fallback.provider, "openai");
    assert_eq!(fallback.model, "gpt-5-mini");
}

#[test]
fn corrupt_legacy_runtime_files_are_tolerated() {
    use kou::config::load_config_with_env;

    let dir = TempDir::new().unwrap();
    write_config(
        dir.path(),
        json!({ "model": "openai/gpt-5", "dataDir": "state" }),
    );
    let state = dir.path().join("state");
    fs::create_dir_all(&state).unwrap();
    fs::write(state.join("model.json"), "{ not json").unwrap();
    fs::write(state.join("fallback.json"), "[1, 2]").unwrap();
    fs::write(state.join("provider.json"), "null").unwrap();
    fs::write(dir.path().join("providers.json"), "{ broken").unwrap();

    let config = load_config_with_env(dir.path(), empty_env).unwrap();
    let default = config.model_profiles.get(DEFAULT_MODEL_PROFILE_ID).unwrap();
    assert_eq!(default.primary.provider, "openai");
    assert_eq!(default.primary.model, "gpt-5");
    assert_eq!(default.primary.reasoning, "provider-default");
    assert!(default.fallback.is_none());
    let stored: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(dir.path().join("kou.config.json")).unwrap())
            .unwrap();
    assert!(stored.get("model").is_none());
    assert_eq!(
        stored["modelProfiles"]["default"]["primary"]["model"],
        "gpt-5"
    );
}

#[test]
fn a_failed_migration_write_keeps_the_original_file_and_uses_the_migrated_shape_in_memory() {
    use kou::config::load_config_with_env;

    let dir = TempDir::new().unwrap();
    write_config(dir.path(), json!({ "model": "openai/gpt-5" }));
    let original = fs::read_to_string(dir.path().join("kou.config.json")).unwrap();
    fs::create_dir_all(dir.path().join("kou.config.json.bak")).unwrap();

    let config = load_config_with_env(dir.path(), empty_env).unwrap();
    let default = config.model_profiles.get(DEFAULT_MODEL_PROFILE_ID).unwrap();
    assert_eq!(default.primary.provider, "openai");
    assert_eq!(default.primary.model, "gpt-5");
    assert_eq!(
        fs::read_to_string(dir.path().join("kou.config.json")).unwrap(),
        original,
        "the config file is left untouched when the backup or write fails"
    );
}

#[test]
fn legacy_view_permissions_migrate_to_widget_and_keep_widget_precedence() {
    use kou::config::load_config_with_env;

    let dir = TempDir::new().unwrap();
    write_config(
        dir.path(),
        json!({
            "permissions": {
                "tools": { "view": { "show": "deny", "rules": "ask", "*": "auto" } }
            }
        }),
    );
    let migrated = load_config_with_env(dir.path(), empty_env).unwrap();
    assert_eq!(
        migrated.permissions.tools.get("widget"),
        Some(&json!({ "show": "deny", "rules": "ask", "*": "auto" }))
    );
    assert!(!migrated.permissions.tools.contains_key("view"));
    let stored: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(dir.path().join("kou.config.json")).unwrap())
            .unwrap();
    assert!(stored["permissions"]["tools"].get("view").is_none());
    let backup = fs::read_to_string(dir.path().join("kou.config.json.bak")).unwrap();
    assert!(backup.contains("\"view\""));
    let again = load_config_with_env(dir.path(), empty_env).unwrap();
    assert!(again.permissions.tools.contains_key("widget"));
    assert_eq!(
        fs::read_to_string(dir.path().join("kou.config.json.bak")).unwrap(),
        backup,
        "the view migration is idempotent"
    );

    let merged_dir = TempDir::new().unwrap();
    write_config(
        merged_dir.path(),
        json!({
            "permissions": {
                "tools": {
                    "view": { "show": "deny", "rules": "ask" },
                    "widget": { "rules": "auto", "*": "deny" }
                }
            }
        }),
    );
    let merged = load_config_with_env(merged_dir.path(), empty_env).unwrap();
    assert_eq!(
        merged.permissions.tools.get("widget"),
        Some(&json!({ "show": "deny", "rules": "auto", "*": "deny" }))
    );

    let string_dir = TempDir::new().unwrap();
    write_config(
        string_dir.path(),
        json!({
            "permissions": {
                "tools": {
                    "view": "ask",
                    "widget": { "show": "deny" }
                }
            }
        }),
    );
    let string_merged = load_config_with_env(string_dir.path(), empty_env).unwrap();
    assert_eq!(
        string_merged.permissions.tools.get("widget"),
        Some(&json!({ "*": "ask", "show": "deny" }))
    );
}
