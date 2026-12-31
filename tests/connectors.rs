use std::collections::{BTreeMap, VecDeque};
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use futures_util::future::BoxFuture;
use kou::connectors::{
    AddressProbe, ConnectorCredential, ConnectorError, ConnectorKind, ConnectorReport,
    ConnectorSource, ConnectorStatus, CredentialSource, CredentialTest, ModelContext,
    PersistedSource, ProbeRequestOptions, ProbeTransport, ProviderSourceRef, ReadOriginOptions,
    companion_of, connector_source_refs, decision_rows, declare_connectors, detect_connectors,
    dismiss_provider, extract_credential, fetch_catalog_models, fetch_decision_models,
    import_response, label_of, model_ids, persist_provider_entry, persist_provider_source,
    persisted_provider_sources, provider_dismissed, provider_for, prune_removed_connector_entries,
    read_origin_sources, remove_provider_entry, remove_provider_source, served_models,
    test_address_with_clock, test_credential, test_credential_with_clock,
};
use kou::integrations::http::{HttpRequest, HttpResponse};
use kou::llm::CatalogEntry;
use serde_json::{Value, json};
use tempfile::tempdir;

fn write(home: &Path, relative: &str, contents: &str) {
    let path = home.join(relative);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, contents).unwrap();
}

fn write_json(home: &Path, relative: &str, value: &Value) {
    write(home, relative, &serde_json::to_string(value).unwrap());
}

fn home_text(home: &Path) -> String {
    home.to_string_lossy().into_owned()
}

fn read_value(path: &Path) -> Value {
    serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap()
}

fn report_for(home: &str, id: &str) -> ConnectorReport {
    detect_connectors(home)
        .into_iter()
        .find(|r| r.id == id)
        .unwrap()
}

fn jwt(offset_seconds: i64) -> String {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;
    let payload = URL_SAFE_NO_PAD.encode(json!({ "exp": now + offset_seconds }).to_string());
    format!("header.{payload}.signature")
}

type ReplyFn = dyn Fn(&HttpRequest) -> Result<HttpResponse, String> + Send + Sync;
struct FakeTransport {
    calls: Mutex<Vec<(HttpRequest, ProbeRequestOptions)>>,
    reply: Box<ReplyFn>,
}

impl FakeTransport {
    fn new(
        reply: impl Fn(&HttpRequest) -> Result<HttpResponse, String> + Send + Sync + 'static,
    ) -> Self {
        FakeTransport {
            calls: Mutex::new(Vec::new()),
            reply: Box::new(reply),
        }
    }
    fn calls(&self) -> Vec<(HttpRequest, ProbeRequestOptions)> {
        self.calls.lock().unwrap().clone()
    }
}

impl ProbeTransport for FakeTransport {
    fn send<'a>(
        &'a self,
        request: HttpRequest,
        options: ProbeRequestOptions,
    ) -> BoxFuture<'a, Result<HttpResponse, String>> {
        self.calls.lock().unwrap().push((request.clone(), options));
        let reply = (self.reply)(&request);
        Box::pin(async move { reply })
    }
}

fn fixed_clock(first: u64, second: u64) -> impl Fn() -> u64 + Send + Sync {
    let queue = Arc::new(Mutex::new(VecDeque::from([first, second])));
    move || queue.lock().unwrap().pop_front().unwrap_or(second)
}

fn reply(status: u16, body: impl Into<String>) -> Result<HttpResponse, String> {
    Ok(HttpResponse {
        status,
        body: body.into(),
    })
}

#[test]
fn detects_sources_without_leaking_secrets() {
    let home = tempdir().unwrap();
    let reports = detect_connectors(&home_text(home.path()));
    assert_eq!(
        reports.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
        ["codex", "opencode"]
    );
    assert!(
        reports
            .iter()
            .all(|r| !r.found && r.sources.is_empty() && !r.reads.is_empty())
    );
    assert!(matches!(
        extract_credential("missing", "missing:x", &home_text(home.path())),
        Err(ConnectorError::UnknownConnector)
    ));
    assert!(matches!(
        extract_credential("opencode", "opencode:deepseek", ""),
        Err(ConnectorError::NoHome)
    ));
    let (key, oauth, refresh, byok) = (
        "sk-synthetic-go",
        "synthetic-access",
        "synthetic-refresh",
        "synthetic-byok",
    );
    write_json(
        home.path(),
        ".local/share/opencode/auth.json",
        &json!({
            "opencode": { "type": "oauth", "access": oauth, "refresh": refresh, "expires": 4102444800000u64 },
            "deepseek": { "type": "key", "key": byok }
        }),
    );
    let opencode = report_for(&home_text(home.path()), "opencode");
    assert!(opencode.found && opencode.sources.len() == 1);
    let source = &opencode.sources[0];
    assert_eq!(
        (
            source.id.as_str(),
            source.status,
            source.kind,
            source.provider.as_deref()
        ),
        (
            "opencode:opencode",
            ConnectorStatus::Ready,
            ConnectorKind::Oauth,
            Some("opencode")
        )
    );
    assert!(source.expires_at.is_some());
    let dump = serde_json::to_string(&detect_connectors(&home_text(home.path()))).unwrap();
    assert!(
        [key, oauth, refresh, byok]
            .iter()
            .all(|secret| !dump.contains(secret))
    );
    let credential =
        extract_credential("opencode", "opencode:opencode", &home_text(home.path())).unwrap();
    assert_eq!(
        (
            credential.api_key.as_str(),
            credential.base_url.as_str(),
            credential.api_key_env.as_str()
        ),
        (
            oauth,
            "https://opencode.ai/zen/go/v1",
            "OPENCODE_GO_API_KEY"
        )
    );
    assert_eq!(credential.source.unwrap().connector, "opencode");
    let byok_home = tempdir().unwrap();
    write_json(
        byok_home.path(),
        ".local/share/opencode/auth.json",
        &json!({ "deepseek": { "type": "key", "key": key } }),
    );
    let report = report_for(&home_text(byok_home.path()), "opencode");
    assert!(report.found && report.sources.is_empty());
    assert_eq!(report.detail.as_deref(), Some("no-own-account"));
    assert!(matches!(
        extract_credential(
            "opencode",
            "opencode:deepseek",
            &home_text(byok_home.path())
        ),
        Err(ConnectorError::UnknownProvider)
    ));
    let broken = tempdir().unwrap();
    write(broken.path(), ".codex/auth.json", "{ not json");
    let report = report_for(&home_text(broken.path()), "codex");
    assert!(report.found && report.sources.is_empty());
    assert_eq!(report.detail.as_deref(), Some("unreadable-file"));
    write_json(
        broken.path(),
        ".local/share/opencode/auth.json",
        &json!({ "opencode": { "type": "key", "key": "" } }),
    );
    let source = report_for(&home_text(broken.path()), "opencode")
        .sources
        .remove(0);
    assert_eq!(
        (source.status, source.detail.as_deref()),
        (ConnectorStatus::Unreadable, Some("empty-credential"))
    );
    assert!(matches!(
        extract_credential("opencode", "opencode:opencode", &home_text(broken.path())),
        Err(ConnectorError::EmptyCredential)
    ));
    write_json(
        broken.path(),
        ".codex/auth.json",
        &json!({ "auth_mode": "chatgpt", "OPENAI_API_KEY": null }),
    );
    let report = report_for(&home_text(broken.path()), "codex");
    assert!(report.found && report.sources.is_empty());
    assert_eq!(report.detail.as_deref(), Some("no-credential"));
    let no_home = detect_connectors("");
    assert!(
        no_home
            .iter()
            .all(|r| !r.found && r.reads.is_empty() && r.detail.as_deref() == Some("no-home"))
    );
    assert!(
        declare_connectors("")
            .iter()
            .all(|entry| entry.reads.is_empty())
    );
    assert!(
        declare_connectors(&home_text(home.path()))
            .iter()
            .all(|entry| !entry.reads.is_empty())
    );
}

#[test]
fn imports_codex_and_opencode_sources() {
    let home = tempdir().unwrap();
    let (session, old_session) = (jwt(1800), jwt(-60));
    write_json(
        home.path(),
        ".codex/auth.json",
        &json!({
            "auth_mode": "chatgpt", "OPENAI_API_KEY": "sk-synthetic-codex-key",
            "tokens": { "access_token": session, "account_id": "acct-synthetic" }
        }),
    );
    write(
        home.path(),
        ".codex/version.json",
        r#"{"latest_version":"0.21.0"}"#,
    );
    let report = report_for(&home_text(home.path()), "codex");
    assert_eq!(report.sources.len(), 2);
    let source = report
        .sources
        .iter()
        .find(|s| s.id == "codex:session")
        .unwrap();
    assert_eq!(
        (source.kind, source.status, source.expires_at.is_some()),
        (ConnectorKind::Oauth, ConnectorStatus::Ready, true)
    );
    let credential = extract_credential("codex", "codex:session", &home_text(home.path())).unwrap();
    assert_eq!(
        (
            credential.api_key.as_str(),
            credential.provider.as_str(),
            credential.api.as_str()
        ),
        (session.as_str(), "codex", "openai-responses")
    );
    let env = credential.env.unwrap();
    assert_eq!(
        (
            env.get("OPENAI_ACCESS_TOKEN").map(String::as_str),
            env.get("CHATGPT_ACCOUNT_ID").map(String::as_str),
            env.get("CODEX_CLIENT_VERSION").map(String::as_str)
        ),
        (
            Some(session.as_str()),
            Some("acct-synthetic"),
            Some("0.21.0")
        )
    );
    let key_credential =
        extract_credential("codex", "codex:api-key", &home_text(home.path())).unwrap();
    assert_eq!(key_credential.api_key, "sk-synthetic-codex-key");
    assert_eq!(
        key_credential
            .env
            .unwrap()
            .get("OPENAI_ACCESS_TOKEN")
            .map(String::as_str),
        Some("sk-synthetic-codex-key")
    );
    let old_home = tempdir().unwrap();
    write_json(
        old_home.path(),
        ".codex/auth.json",
        &json!({ "tokens": { "access_token": old_session } }),
    );
    assert_eq!(
        report_for(&home_text(old_home.path()), "codex").sources[0].status,
        ConnectorStatus::Ready
    );
    assert_eq!(
        extract_credential("codex", "codex:session", &home_text(old_home.path()))
            .unwrap()
            .api_key,
        old_session
    );
    let opencode_home = tempdir().unwrap();
    let (go_key, old_key) = ("synthetic-go-key", "synthetic-old-key");
    write_json(
        opencode_home.path(),
        ".local/share/opencode/auth.json",
        &json!({
            "opencode-go": { "type": "key", "key": go_key }, "opencode": { "type": "key", "key": old_key },
            "deepseek": { "type": "key", "key": "synthetic-byok" }
        }),
    );
    let report = report_for(&home_text(opencode_home.path()), "opencode");
    assert!(report.sources.len() == 1 && report.sources[0].id == "opencode:opencode-go");
    assert_eq!(report.sources[0].status, ConnectorStatus::Ready);
    let current = extract_credential(
        "opencode",
        "opencode:opencode-go",
        &home_text(opencode_home.path()),
    )
    .unwrap();
    assert_eq!(
        (current.api_key.as_str(), current.base_url.as_str()),
        (go_key, "https://opencode.ai/zen/go/v1")
    );
    assert_eq!(
        extract_credential(
            "opencode",
            "opencode:opencode",
            &home_text(opencode_home.path())
        )
        .unwrap()
        .api_key,
        old_key
    );
    assert!(matches!(
        extract_credential(
            "opencode",
            "opencode:deepseek",
            &home_text(opencode_home.path())
        ),
        Err(ConnectorError::UnknownProvider)
    ));
    let strict_home = tempdir().unwrap();
    write_json(
        strict_home.path(),
        ".local/share/opencode/auth.json",
        &json!({ "opencode-go": { "type": "key", "key": go_key } }),
    );
    assert!(matches!(
        extract_credential(
            "opencode",
            "opencode:opencode",
            &home_text(strict_home.path())
        ),
        Err(ConnectorError::SourceNotFound)
    ));
    let zen_ref = companion_of(&ProviderSourceRef {
        connector: "opencode".into(),
        source: "opencode:opencode-go".into(),
    })
    .unwrap();
    assert_eq!(
        (
            zen_ref.provider.as_str(),
            zen_ref.connector.as_str(),
            zen_ref.source.as_str()
        ),
        ("opencode-zen", "opencode-zen", "opencode-zen:opencode-go")
    );
    let zen = extract_credential(
        &zen_ref.connector,
        &zen_ref.source,
        &home_text(strict_home.path()),
    )
    .unwrap();
    assert_eq!(
        (
            zen.provider.as_str(),
            zen.api_key.as_str(),
            zen.base_url.as_str(),
            zen.api_key_env.as_str()
        ),
        (
            "opencode-zen",
            go_key,
            "https://opencode.ai/inference/openai/v1",
            "OPENCODE_ZEN_API_KEY"
        )
    );
    assert!(matches!(
        extract_credential(
            "opencode-zen",
            "opencode:opencode-go",
            &home_text(strict_home.path())
        ),
        Err(ConnectorError::UnknownProvider)
    ));
    assert!(
        companion_of(&ProviderSourceRef {
            connector: "codex".into(),
            source: "codex:session".into()
        })
        .is_none()
    );
    let empty_home = tempdir().unwrap();
    write_json(
        empty_home.path(),
        ".local/share/opencode/auth.json",
        &json!({
            "opencode": { "type": "key", "key": old_key }, "opencode-go": { "type": "key", "key": "" }
        }),
    );
    let report = report_for(&home_text(empty_home.path()), "opencode");
    assert_eq!(
        (
            report.sources[0].id.as_str(),
            report.sources[0].status,
            report.sources[0].detail.as_deref()
        ),
        (
            "opencode:opencode-go",
            ConnectorStatus::Unreadable,
            Some("empty-credential")
        )
    );
    assert!(matches!(
        extract_credential(
            "opencode",
            "opencode:opencode-go",
            &home_text(empty_home.path())
        ),
        Err(ConnectorError::EmptyCredential)
    ));
    assert_eq!(
        extract_credential(
            "opencode",
            "opencode:opencode",
            &home_text(empty_home.path())
        )
        .unwrap()
        .api_key,
        old_key
    );
}

#[test]
fn follows_the_active_store_account() {
    let home = tempdir().unwrap();
    write_json(
        home.path(),
        ".local/share/opencode/auth.json",
        &json!({ "opencode-go": { "type": "key", "key": "synthetic-legacy" } }),
    );
    let db_path = home.path().join(".local/share/opencode/opencode.db");
    let db = rusqlite::Connection::open(&db_path).unwrap();
    db.execute("create table credential (id text, integration_id text, label text, value text, active integer)", []).unwrap();
    let exp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis()
        + 3_600_000;
    let oauth = |access: &str| {
        json!({ "type": "oauth", "access": access, "refresh": "synthetic-refresh", "expires": exp })
            .to_string()
    };
    for (id, token, active) in [
        ("cred_a", "synthetic-active", 1),
        ("cred_b", "synthetic-other", 0),
    ] {
        db.execute(
            "insert into credential values (?1, 'opencode', 'Default', ?2, ?3)",
            rusqlite::params![id, oauth(token), active],
        )
        .unwrap();
    }
    drop(db);
    let home_str = home_text(home.path());
    let report = report_for(&home_str, "opencode");
    assert!(report.found && report.sources[0].id == "opencode:active");
    assert_eq!(
        (report.sources[0].kind, report.sources[0].status),
        (ConnectorKind::Oauth, ConnectorStatus::Ready)
    );
    let dump = serde_json::to_string(&report).unwrap();
    assert!(
        [
            "synthetic-active",
            "synthetic-refresh",
            "synthetic-other",
            "synthetic-legacy"
        ]
        .iter()
        .all(|s| !dump.contains(s))
    );
    assert_eq!(
        extract_credential("opencode", "opencode:opencode-go", &home_str)
            .unwrap()
            .api_key,
        "synthetic-active"
    );
    let zen_ref = companion_of(&ProviderSourceRef {
        connector: "opencode".into(),
        source: "opencode:active".into(),
    })
    .unwrap();
    let zen = extract_credential(&zen_ref.connector, &zen_ref.source, &home_str).unwrap();
    assert_eq!(
        (zen.provider.as_str(), zen.api_key.as_str()),
        ("opencode-zen", "synthetic-active")
    );
    let db = rusqlite::Connection::open(&db_path).unwrap();
    db.execute(
        "update credential set active = case id when 'cred_a' then 0 when 'cred_b' then 1 end",
        [],
    )
    .unwrap();
    drop(db);
    assert_eq!(
        extract_credential("opencode", "opencode:active", &home_str)
            .unwrap()
            .api_key,
        "synthetic-other"
    );
    let db = rusqlite::Connection::open(&db_path).unwrap();
    db.execute("update credential set active = 0", []).unwrap();
    drop(db);
    assert_eq!(
        extract_credential("opencode", "opencode:opencode-go", &home_str)
            .unwrap()
            .api_key,
        "synthetic-legacy"
    );
    assert_eq!(
        report_for(&home_str, "opencode").sources[0].id,
        "opencode:opencode-go"
    );
}

#[test]
fn persists_provider_entries_sources_and_pruning() {
    let (cwd, data_dir) = (tempdir().unwrap(), tempdir().unwrap());
    write_json(
        cwd.path(),
        "providers.json",
        &json!({ "openai": { "baseURL": "", "api": "openai-completions", "apiKeyEnv": "OPENAI_API_KEY" } }),
    );
    let reference = ProviderSourceRef {
        connector: "codex".into(),
        source: "codex:session".into(),
    };
    assert!(persist_provider_entry("codex", cwd.path(), &[], Some(&reference)).wrote);
    let written = read_value(&cwd.path().join("providers.json"));
    assert_eq!(
        (
            written["codex"]["api"].clone(),
            written["codex"]["source"]["source"].clone()
        ),
        (json!("openai-responses"), json!("codex:session"))
    );
    assert!(written["codex"].get("label").is_none() && written.get("openai").is_some());
    assert_eq!(
        persisted_provider_sources(cwd.path()),
        vec![PersistedSource {
            provider: "codex".into(),
            connector: "codex".into(),
            source: "codex:session".into()
        }]
    );
    assert!(!persist_provider_entry("mimo", cwd.path(), &[], None).wrote);
    assert!(remove_provider_entry("codex", cwd.path()).removed);
    let after = read_value(&cwd.path().join("providers.json"));
    assert!(after.get("codex").is_none() && after.get("openai").is_some());
    assert!(
        persisted_provider_sources(cwd.path()).is_empty()
            && !remove_provider_entry("codex", cwd.path()).removed
    );
    let invalid = tempdir().unwrap();
    let broken = "{ \"openai\": { \"baseURL\": \"https://example.com/v1\" }, }";
    write(invalid.path(), "providers.json", broken);
    assert!(persist_provider_entry("codex", invalid.path(), &[], None).wrote);
    assert_eq!(
        fs::read_to_string(invalid.path().join("providers.json.invalid.bak")).unwrap(),
        broken
    );
    let store_cwd = tempdir().unwrap();
    write_json(
        store_cwd.path(),
        "providers.json",
        &json!({ "legacy": { "api": "openai-completions", "baseURL": "https://legacy.example/v1", "apiKeyEnv": "LEGACY_KEY", "source": { "connector": "opencode", "source": "opencode:legacy" } } }),
    );
    assert!(persist_provider_source("codex", &reference, data_dir.path()).wrote);
    assert!(
        persist_provider_source(
            "openai",
            &ProviderSourceRef {
                connector: "opencode".into(),
                source: "opencode:opencode".into()
            },
            data_dir.path()
        )
        .wrote
    );
    assert!(persist_provider_source("codex", &reference, data_dir.path()).wrote);
    assert_eq!(
        read_value(&data_dir.path().join("connector-sources.json")),
        json!({ "codex": { "connector": "codex", "source": "codex:session" }, "openai": { "connector": "opencode", "source": "opencode:opencode" } })
    );
    let env = BTreeMap::from([(
        "KOU_CONNECTOR_SOURCES".into(),
        "codex:extra,claude:session".into(),
    )]);
    let extract = |connector: &str, source: &str| {
        Ok(ConnectorCredential {
            provider: if connector == "codex" {
                "codex"
            } else {
                "openai"
            }
            .into(),
            base_url: "https://api.example.test/v1".into(),
            api: "openai-completions".into(),
            api_key_env: "API_KEY".into(),
            api_key: "synthetic-secret-never-stored".into(),
            models: Vec::new(),
            env: None,
            source: Some(CredentialSource {
                connector: connector.into(),
                source: source.into(),
                home: None,
            }),
        })
    };
    let origins = read_origin_sources(&ReadOriginOptions {
        data_dir: data_dir.path(),
        cwd: store_cwd.path(),
        env: &env,
        home: &home_text(store_cwd.path()),
        extract: Some(&extract),
        on_error: None,
    });
    let mut sources: Vec<_> = origins.iter().map(|o| o.source.clone()).collect();
    sources.sort();
    assert_eq!(
        sources,
        [
            "codex:extra",
            "codex:session",
            "opencode:legacy",
            "opencode:opencode"
        ]
    );
    assert!(origins.iter().all(|o| o.credential.is_some()));
    let file_text = fs::read_to_string(data_dir.path().join("connector-sources.json")).unwrap();
    assert!(!file_text.contains("synthetic-secret-never-stored") && !file_text.contains("apiKey"));
    assert!(
        remove_provider_source("codex", data_dir.path()).removed
            && !remove_provider_source("codex", data_dir.path()).removed
    );
    assert_eq!(
        read_value(&data_dir.path().join("connector-sources.json"))
            .as_object()
            .unwrap()
            .keys()
            .collect::<Vec<_>>(),
        ["openai"]
    );
    dismiss_provider("codex", data_dir.path()).unwrap();
    assert!(
        provider_dismissed("codex", data_dir.path())
            && !provider_dismissed("openai", data_dir.path())
    );
    let failing = |connector: &str, source: &str| {
        if source == "codex:extra" {
            Err(ConnectorError::EmptyCredential)
        } else {
            extract(connector, source)
        }
    };
    let errors = Mutex::new(Vec::new());
    let on_error = |source: &str, reason: &str| {
        errors
            .lock()
            .unwrap()
            .push((source.to_owned(), reason.to_owned()))
    };
    let origins = read_origin_sources(&ReadOriginOptions {
        data_dir: data_dir.path(),
        cwd: store_cwd.path(),
        env: &env,
        home: &home_text(store_cwd.path()),
        extract: Some(&failing),
        on_error: Some(&on_error),
    });
    assert!(
        origins
            .iter()
            .any(|o| o.source == "codex:extra" && o.credential.is_none())
    );
    assert_eq!(
        *errors.lock().unwrap(),
        [("codex:extra".to_owned(), "empty credential".to_owned())]
    );
    let retired = json!({
        "manual": { "api": "openai-completions", "baseURL": "https://manual.example/v1", "apiKeyEnv": "MANUAL_KEY" },
        "codex": { "api": "openai-responses", "source": { "connector": "codex", "source": "codex:session" } },
        "grok-cli": { "api": "openai-responses", "source": { "connector": "grok", "source": "grok:session" } }
    });
    let retired_sources = json!({
        "codex": { "connector": "codex", "source": "codex:session" },
        "openai": { "connector": "opencode", "source": "opencode:opencode" },
        "grok-cli": { "connector": "grok", "source": "grok:session" }
    });
    let (prune_cwd, prune_data) = (tempdir().unwrap(), tempdir().unwrap());
    let providers_path = prune_cwd.path().join("providers.json");
    let sources_path = prune_data.path().join("connector-sources.json");
    fs::write(
        &providers_path,
        serde_json::to_string_pretty(&retired).unwrap(),
    )
    .unwrap();
    fs::write(
        &sources_path,
        serde_json::to_string_pretty(&retired_sources).unwrap(),
    )
    .unwrap();
    assert_eq!(
        prune_removed_connector_entries(prune_cwd.path(), prune_data.path()).len(),
        2
    );
    let mut keys: Vec<_> = read_value(&providers_path)
        .as_object()
        .unwrap()
        .keys()
        .cloned()
        .collect();
    keys.sort();
    assert_eq!(keys, ["codex", "manual"]);
    assert_eq!(
        read_value(&sources_path),
        json!({ "codex": { "connector": "codex", "source": "codex:session" }, "openai": { "connector": "opencode", "source": "opencode:opencode" } })
    );
    assert_eq!(
        (
            read_value(&prune_cwd.path().join("providers.json.bak")),
            read_value(&prune_data.path().join("connector-sources.json.bak"))
        ),
        (retired.clone(), retired_sources)
    );
    assert!(prune_removed_connector_entries(prune_cwd.path(), prune_data.path()).is_empty());
    let prune_env = BTreeMap::from([(
        "KOU_CONNECTOR_SOURCES".into(),
        "claude:session,codex:session,unknown:x".into(),
    )]);
    assert_eq!(
        connector_source_refs(prune_data.path(), prune_cwd.path(), &prune_env),
        ["codex:session", "opencode:opencode"]
    );
    let failure_dir = tempdir().unwrap();
    fs::write(
        failure_dir.path().join("providers.json"),
        serde_json::to_string(&retired).unwrap(),
    )
    .unwrap();
    fs::create_dir(failure_dir.path().join("providers.json.bak")).unwrap();
    assert!(prune_removed_connector_entries(failure_dir.path(), prune_data.path()).is_empty());
    assert_eq!(
        read_value(&failure_dir.path().join("providers.json")),
        retired
    );
}

#[tokio::test]
async fn probes_credentials_with_fake_transport() {
    let credential = ConnectorCredential {
        provider: "codex".into(),
        base_url: "https://chatgpt.com/backend-api/codex".into(),
        api: "openai-responses".into(),
        api_key_env: "OPENAI_ACCESS_TOKEN".into(),
        api_key: "synthetic-secret-token".into(),
        models: Vec::new(),
        env: Some(BTreeMap::from([(
            "CHATGPT_ACCOUNT_ID".into(),
            "acct-synthetic".into(),
        )])),
        source: None,
    };
    let failing = FakeTransport::new(|_| reply(500, "nope"));
    let unknown = test_credential(
        &failing,
        &ConnectorCredential {
            provider: "mimo".into(),
            ..credential.clone()
        },
    )
    .await;
    assert!(!unknown.ok && unknown.ms == 0 && unknown.model.is_empty());
    assert!(
        unknown
            .error
            .unwrap()
            .contains("does not know this provider's address")
    );
    let failed = test_credential(&failing, &credential).await;
    assert!(!failed.ok && failed.model.is_empty());
    assert!(
        failed
            .error
            .unwrap()
            .contains("did not return its model list")
    );
    let calls = failing.calls();
    assert_eq!(calls.len(), 1);
    assert_eq!(
        (calls[0].0.method.as_str(), calls[0].0.url.as_str()),
        (
            "GET",
            "https://chatgpt.com/backend-api/codex/models?client_version="
        )
    );
    assert_eq!(
        (calls[0].1.timeout_ms, calls[0].1.follow_redirects),
        (4000, true)
    );
    let headers: BTreeMap<_, _> = calls[0].0.headers.iter().cloned().collect();
    assert_eq!(
        (
            headers.get("authorization").map(String::as_str),
            headers.get("chatgpt-account-id").map(String::as_str),
            headers.get("originator").map(String::as_str)
        ),
        (
            Some("Bearer synthetic-secret-token"),
            Some("acct-synthetic"),
            Some("codex_cli_rs")
        )
    );
    let ok_transport =
        FakeTransport::new(|_| reply(200, r#"{"models":[{"slug":"gpt-6.3-astra"}]}"#));
    let passed =
        test_credential_with_clock(&ok_transport, &credential, &fixed_clock(100, 112)).await;
    assert!(passed.ok && passed.model.is_empty() && passed.ms == 12 && passed.error.is_none());
    let redirecting = FakeTransport::new(|_| reply(302, ""));
    let synchronized = ConnectorCredential {
        source: Some(CredentialSource {
            connector: "codex".into(),
            source: "codex:session".into(),
            home: Some("C:/synthetic".into()),
        }),
        ..credential.clone()
    };
    assert!(!test_credential(&redirecting, &synchronized).await.ok);
    let calls = redirecting.calls();
    assert_eq!(calls.len(), 1);
    assert!(!calls[0].1.follow_redirects);
}

#[tokio::test]
async fn probes_a_model_address_with_fake_transport() {
    let sse = "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":null}]}\n\ndata: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n";
    let transport = FakeTransport::new(move |_| reply(200, sse));
    let address = AddressProbe {
        base_url: "https://api.example.test/v1/".into(),
        api_key: "synthetic-address-key".into(),
        model: "probe-model".into(),
        api: None,
    };
    let result = test_address_with_clock(&transport, &address, &fixed_clock(20, 27)).await;
    assert!(result.ok && result.model == "probe-model" && result.ms == 7);
    let calls = transport.calls();
    assert_eq!(
        calls[0].0.url,
        "https://api.example.test/v1/chat/completions"
    );
    let body: Value = serde_json::from_str(calls[0].0.body.as_deref().unwrap()).unwrap();
    assert_eq!(
        (body["stream"].clone(), body["model"].clone()),
        (json!(true), json!("probe-model"))
    );
    let headers: BTreeMap<_, _> = calls[0].0.headers.iter().cloned().collect();
    assert_eq!(
        headers.get("authorization").map(String::as_str),
        Some("Bearer synthetic-address-key")
    );
    let secret = "synthetic-address-key";
    let failing = FakeTransport::new(move |_| {
        reply(
            401,
            json!({ "error": { "message": format!("bad key {secret}") } }).to_string(),
        )
    });
    let denied = test_address_with_clock(&failing, &address, &fixed_clock(30, 35)).await;
    assert!(!denied.ok && denied.ms == 5);
    let error = denied.error.unwrap();
    assert!(error.contains("[redacted]") && !error.contains(secret));
    let empty = FakeTransport::new(|_| reply(200, ""));
    let empty_result = test_address_with_clock(&empty, &address, &fixed_clock(0, 1)).await;
    assert!(!empty_result.ok);
    assert_eq!(
        empty_result.error.as_deref(),
        Some("the provider replied empty")
    );
    let responses = FakeTransport::new(|_| {
        reply(
            200,
            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"ok\"}\n\n",
        )
    });
    let responses_address = AddressProbe {
        api: Some("openai-responses".into()),
        ..address.clone()
    };
    assert!(
        test_address_with_clock(&responses, &responses_address, &fixed_clock(0, 2))
            .await
            .ok
    );
    assert_eq!(
        responses.calls()[0].0.url,
        "https://api.example.test/v1/responses"
    );
}

#[tokio::test]
async fn resolves_provider_catalog_and_models() {
    let codex = provider_for("codex").unwrap();
    assert_eq!(
        (
            codex.api.as_str(),
            codex.base_url.as_str(),
            codex.api_key_env.as_str()
        ),
        (
            "openai-responses",
            "https://chatgpt.com/backend-api/codex",
            "OPENAI_ACCESS_TOKEN"
        )
    );
    let headers = codex.headers.as_ref().unwrap();
    assert_eq!(
        (
            headers.get("originator").map(String::as_str),
            headers.get("chatgpt-account-id").map(String::as_str)
        ),
        (Some("codex_cli_rs"), Some("$CHATGPT_ACCOUNT_ID"))
    );
    assert_eq!(
        codex.models_query.as_deref(),
        Some("client_version=$CODEX_CLIENT_VERSION")
    );
    assert!(
        !serde_json::to_string(&codex)
            .unwrap()
            .contains("\"apiKey\"")
    );
    assert!(provider_for("xiaomi-mimo").is_none() && provider_for("mimo").is_none());
    assert_eq!(
        provider_for("qwen-code").unwrap().base_url,
        provider_for("qwen-cloud").unwrap().base_url
    );
    assert_eq!(
        (
            label_of("qwen-code").as_str(),
            label_of("grok").as_str(),
            label_of("unknown-source").as_str()
        ),
        ("Qwen Cloud", "Grok", "unknown-source")
    );
    assert_eq!(
        (
            provider_for("grok").unwrap().base_url.as_str(),
            provider_for("opencode").unwrap().base_url.as_str(),
            provider_for("opencode-zen").unwrap().base_url.as_str()
        ),
        (
            "https://api.x.ai/v1",
            "https://opencode.ai/zen/go/v1",
            "https://opencode.ai/inference/openai/v1"
        )
    );
    assert_eq!(
        (
            serde_json::to_string(&ConnectorStatus::Unsupported)
                .unwrap()
                .as_str(),
            serde_json::to_string(&ConnectorStatus::Unrouted)
                .unwrap()
                .as_str()
        ),
        ("\"unsupported\"", "\"unrouted\"")
    );
    let transport = FakeTransport::new(|request| {
        assert!(request.url.ends_with("/models"));
        let headers: BTreeMap<_, _> = request.headers.iter().cloned().collect();
        assert!(
            headers
                .get("user-agent")
                .map(|a| a.starts_with("kou/"))
                .unwrap_or(false)
        );
        reply(200, json!({ "data": [{ "id": "chat-1", "type": "chat" }, { "id": "dec-1", "type": "decision" }, { "id": "picture", "type": "image" }, { "id": "dec-2", "type": "decision" }] }).to_string())
    });
    let mut catalog = BTreeMap::new();
    catalog.insert(
        "zen".to_owned(),
        CatalogEntry {
            api: "openai-completions".into(),
            base_url: "https://opencode.ai/inference/openai/v1".into(),
            api_key_env: "ZEN_KEY".into(),
            ..CatalogEntry::default()
        },
    );
    catalog.insert(
        "local".to_owned(),
        CatalogEntry {
            api: "openai-completions".into(),
            base_url: "http://127.0.0.1:8100/v1".into(),
            api_key_env: "LOCAL_KEY".into(),
            decision_models: Some(vec!["jevk5-4b".into()]),
            ..CatalogEntry::default()
        },
    );
    let env = BTreeMap::new();
    let ctx = ModelContext {
        catalog: &catalog,
        env: &env,
        redirect_error: false,
    };
    assert_eq!(
        fetch_catalog_models(&transport, "zen", &ctx).await,
        ["chat-1"]
    );
    assert_eq!(transport.calls().len(), 1);
    assert_eq!(
        fetch_decision_models(&transport, "zen", &ctx).await,
        ["dec-1", "dec-2"]
    );
    assert_eq!(transport.calls().len(), 2);
    assert_eq!(
        fetch_decision_models(&transport, "local", &ctx).await,
        ["jevk5-4b"]
    );
    assert_eq!(transport.calls().len(), 2);
    let rows = vec![
        json!({ "id": "keep", "visibility": "show" }),
        json!({ "id": "hidden", "visibility": "hide" }),
        json!({ "slug": "slug-only" }),
    ];
    assert_eq!(
        model_ids(&served_models("https://api.example.test/v1", &rows)),
        ["keep", "slug-only"]
    );
    let zen_rows = vec![
        json!({ "id": "chat", "type": "chat" }),
        json!({ "id": "decision", "type": "decision" }),
        json!({ "id": "image", "type": "image" }),
    ];
    assert_eq!(
        (
            model_ids(&served_models(
                "https://opencode.ai/inference/openai/v1",
                &zen_rows
            )),
            model_ids(&decision_rows(&zen_rows))
        ),
        (vec!["chat".to_owned()], vec!["decision".to_owned()])
    );
    let credential = ConnectorCredential {
        provider: "synthetic".into(),
        base_url: "https://api.example.com/v1".into(),
        api: "openai-completions".into(),
        api_key_env: "SYNTHETIC_API_KEY".into(),
        api_key: "synthetic-secret".into(),
        models: vec!["synthetic-model".into()],
        env: Some(BTreeMap::from([(
            "SYNTHETIC_ACCOUNT".into(),
            "synthetic-account-secret".into(),
        )])),
        source: None,
    };
    let response = import_response(
        &credential,
        Some(CredentialTest {
            ok: false,
            model: "synthetic-model".into(),
            ms: 4,
            error: Some("401 synthetic-secret synthetic-account-secret".into()),
        }),
    );
    let text = serde_json::to_string(&response).unwrap();
    assert!(!text.contains("synthetic-secret") && !text.contains("synthetic-account-secret"));
    assert_eq!(response.api_key, "");
    assert!(response.env.is_none());
    assert_eq!(
        response.test.as_ref().unwrap().error.as_deref(),
        Some("test_failed")
    );
    let source = ConnectorSource {
        id: "synthetic:one".into(),
        label: "Synthetic".into(),
        kind: ConnectorKind::Key,
        status: ConnectorStatus::Unsupported,
        provider: None,
        expires_at: None,
        detail: Some("unsupported".into()),
    };
    let serialized = serde_json::to_value(&source).unwrap();
    assert_eq!(
        (serialized["status"].clone(), serialized["kind"].clone()),
        (json!("unsupported"), json!("key"))
    );
}
