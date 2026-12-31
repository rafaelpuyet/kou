// Server self-update: signed manifest, version gating, verified downloads, packaging,
// pending/last-result coordination, rollback, and feed override/opt-out behavior.
use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use ed25519_dalek::{Signer, SigningKey};
use flate2::Compression;
use flate2::write::GzEncoder;
use kou::update::*;
use kou_protocol::{UpdateAsset, UpdateManifest, UpdateState};
use tokio::sync::mpsc;

const FEED: &str = "https://feed.test/kou-update.json";
const ARCHIVE_URL: &str = "https://feed.test/kou-server-99.0.0.tar.gz";
const ARCHIVE: &[u8] = b"fake-server-archive";
const LOCK: &str = r#"{"version":"1.0.0","lockfileVersion":3,"packages":{"":{"version":"1.0.0"},"node_modules/dep":{"version":"1.0.0"}}}"#;
const PAYLOAD: &[(&str, &str)] = &[
    ("src/index.ts", "// new server\n"),
    (
        "packages/protocol/package.json",
        r#"{"name":"@kou/protocol","version":"99.0.0"}"#,
    ),
    ("packages/protocol/dist/index.js", "export {};\n"),
    ("package.json", r#"{"name":"kou","version":"99.0.0"}"#),
    (
        "package-lock.json",
        r#"{"lockfileVersion":3,"updated":true}"#,
    ),
];

fn key() -> SigningKey {
    SigningKey::from_bytes(&[7u8; 32])
}
fn public_key() -> String {
    STANDARD.encode(key().verifying_key().to_bytes())
}

#[derive(Clone, Default)]
struct MockTransport {
    routes: Arc<Mutex<BTreeMap<String, Result<HttpResponse, TransportError>>>>,
    calls: Arc<Mutex<Vec<String>>>,
}
impl MockTransport {
    fn new() -> Self {
        Self::default()
    }
    fn with_route(self, url: &str, response: Result<HttpResponse, TransportError>) -> Self {
        self.routes.lock().unwrap().insert(url.to_owned(), response);
        self
    }
    fn bytes(self, url: &str, body: &[u8]) -> Self {
        self.with_route(
            url,
            Ok(HttpResponse {
                status: 200,
                content_length: Some(body.len() as u64),
                body: body.to_vec(),
            }),
        )
    }
    fn count(&self) -> usize {
        self.calls.lock().unwrap().len()
    }
}
impl UpdateTransport for MockTransport {
    fn get<'a>(
        &'a self,
        url: &'a str,
        _accept: &'a str,
        _timeout: u64,
    ) -> BoxFuture<'a, Result<HttpResponse, TransportError>> {
        let response = self.routes.lock().unwrap().get(url).cloned();
        let (calls, requested) = (self.calls.clone(), url.to_owned());
        Box::pin(async move {
            calls.lock().unwrap().push(requested);
            response.ok_or_else(|| TransportError::Failed("unexpected url".to_owned()))?
        })
    }
}

fn write_tree(root: &Path, files: &[(&str, &str)]) {
    for (relative, content) in files {
        let path = root.join(relative);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, content).unwrap();
    }
}

fn fixture() -> (tempfile::TempDir, PathBuf, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().join("app");
    let data = dir.path().join("data");
    fs::create_dir_all(&data).unwrap();
    write_tree(
        &base,
        &[
            ("src/index.ts", "// old\n"),
            (
                "packages/protocol/package.json",
                r#"{"name":"@kou/protocol"}"#,
            ),
            ("package.json", r#"{"version":"1.0.0"}"#),
            ("package-lock.json", LOCK),
        ],
    );
    (dir, base, data)
}

fn tar_gz(files: &[(&str, &str)]) -> Vec<u8> {
    let mut builder = tar::Builder::new(GzEncoder::new(Vec::new(), Compression::default()));
    for (path, content) in files {
        let mut header = tar::Header::new_gnu();
        header.set_entry_type(tar::EntryType::Regular);
        header.set_size(content.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();
        builder
            .append_data(&mut header, *path, content.as_bytes())
            .unwrap();
    }
    builder.into_inner().unwrap().finish().unwrap()
}

fn zip_bytes(files: &[(&str, &str)]) -> Vec<u8> {
    let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    let options = zip::write::SimpleFileOptions::default().unix_permissions(0o644);
    for (path, content) in files {
        writer.start_file(*path, options).unwrap();
        writer.write_all(content.as_bytes()).unwrap();
    }
    writer.finish().unwrap().into_inner()
}

fn read(path: &Path) -> String {
    fs::read_to_string(path).unwrap()
}

fn unsigned_manifest(version: &str, archive: &[u8], extra: &str) -> String {
    format!(
        r#"{{"version":"{version}","notes":"Lightning refresh","server":{{"file":"kou-server-99.0.0.tar.gz","sha256":"{}","size":{}{extra}}}}}"#,
        sha256_hex(archive),
        archive.len()
    )
}
fn sign_unsigned(unsigned: &str) -> String {
    let signature = STANDARD.encode(key().sign(unsigned.as_bytes()).to_bytes());
    format!(
        "{{{},\"signature\":\"{signature}\"}}",
        &unsigned[1..unsigned.len() - 1]
    )
}
fn signed_manifest(archive: &[u8], extra: &str) -> (String, UpdateManifest) {
    let unsigned = unsigned_manifest("99.0.0", archive, extra);
    (
        sign_unsigned(&unsigned),
        serde_json::from_str(&unsigned).unwrap(),
    )
}
fn app_env() -> BTreeMap<String, String> {
    BTreeMap::from([("KOU_SERVER_UPDATE".into(), "1".into())])
}
fn install_options(
    base: &Path,
    data: &Path,
    transport: MockTransport,
    env: BTreeMap<String, String>,
) -> ServerInstallOptions {
    let mut options = ServerInstallOptions::new(data);
    options.feed_url = Some(FEED.into());
    options.base_dir = Some(base.to_path_buf());
    options.env = Some(env);
    options.transport = Some(Arc::new(transport));
    options.restart_delay_ms = Some(0);
    options.now_ms = Some(Arc::new(|| 1_700_000_000_000));
    options
}
fn signed_service(transport: MockTransport) -> UpdateService {
    UpdateService::new(UpdateServiceOptions {
        current: Some("1.0.0".into()),
        feed_url: Some(FEED.into()),
        update_public_key: Some(public_key()),
        transport: Some(Arc::new(transport)),
        ..Default::default()
    })
}
fn channels(
    mut options: ServerInstallOptions,
) -> (
    ServerInstall,
    mpsc::UnboundedReceiver<i32>,
    ApplyReporter,
    mpsc::UnboundedReceiver<String>,
) {
    let (exit_tx, exit_rx) = mpsc::unbounded_channel();
    let (report_tx, report_rx) = mpsc::unbounded_channel();
    options.exit = Some(Arc::new(move |code| {
        let _ = exit_tx.send(code);
    }));
    (
        ServerInstall::new(options),
        exit_rx,
        Arc::new(move |message| {
            let _ = report_tx.send(message);
        }),
        report_rx,
    )
}

#[tokio::test]
async fn signed_manifest_drives_version_status_cache_and_apply_once() {
    let (body, _) = signed_manifest(ARCHIVE, "");
    let transport = MockTransport::new().bytes(FEED, body.as_bytes());
    let applied = Arc::new(Mutex::new(0));
    let after_apply = applied.clone();
    let apply: ApplyFn = Arc::new(move |_, _| {
        let applied = after_apply.clone();
        Box::pin(async move {
            *applied.lock().unwrap() += 1;
            Ok(())
        })
    });
    let clock = Arc::new(Mutex::new(1_000i64));
    let reading = clock.clone();
    let options = UpdateServiceOptions {
        current: Some("1.0.0".into()),
        feed_url: Some(FEED.into()),
        update_public_key: Some(public_key()),
        transport: Some(Arc::new(transport.clone())),
        ttl_ms: Some(60_000),
        apply: Some(apply),
        now_ms: Some(Arc::new(move || *reading.lock().unwrap())),
        ..Default::default()
    };
    let service = UpdateService::new(options);
    let first = service.status(false).await;
    let head = (
        first.current.as_str(),
        first.latest.as_deref(),
        first.available,
        first.can_update,
        first.notes.as_deref(),
        first.state,
    );
    assert_eq!(
        head,
        (
            "1.0.0",
            Some("99.0.0"),
            true,
            true,
            Some("Lightning refresh"),
            UpdateState::Idle
        )
    );
    assert!(first.checked_at.is_some() && first.error.is_none());
    service.status(false).await;
    assert_eq!(transport.count(), 1, "the cache answers within the TTL");
    *clock.lock().unwrap() = 61_001;
    service.status(false).await;
    assert_eq!(transport.count(), 2, "an expired cache refreshes the feed");
    assert_eq!(service.apply().await.unwrap().state, UpdateState::Applying);
    assert_eq!(service.apply().await.unwrap().state, UpdateState::Applying);
    assert_eq!(
        *applied.lock().unwrap(),
        1,
        "applying twice does not repeat the apply"
    );
    let same = UpdateService::new(UpdateServiceOptions {
        current: Some("99.0.0".into()),
        feed_url: Some(FEED.into()),
        update_public_key: Some(public_key()),
        transport: Some(Arc::new(transport)),
        ..Default::default()
    });
    let status = same.status(false).await;
    assert_eq!(
        (
            status.latest.as_deref(),
            status.available,
            status.can_update
        ),
        (Some("99.0.0"), false, false)
    );
    assert_eq!(same.apply().await.unwrap_err().0, "No update is available.");
}

#[tokio::test]
async fn verifies_manifest_signatures_and_rejects_untrusted_feeds() {
    let unsigned = unsigned_manifest("99.0.0", ARCHIVE, "");
    let signed = sign_unsigned(&unsigned);
    let tampered = signed.replace("Lightning refresh", "Tampered notes");
    let other_public = STANDARD.encode(
        SigningKey::from_bytes(&[9u8; 32])
            .verifying_key()
            .to_bytes(),
    );
    assert!(verify_manifest_signature_bytes(
        signed.as_bytes(),
        &public_key()
    ));
    assert!(!verify_manifest_signature_bytes(
        signed.as_bytes(),
        &other_public
    ));
    assert!(!verify_manifest_signature_bytes(
        tampered.as_bytes(),
        &public_key()
    ));
    assert!(!verify_manifest_signature_bytes(
        unsigned.as_bytes(),
        &public_key()
    ));
    let mut value: serde_json::Value = serde_json::from_str(&unsigned).unwrap();
    let payload = UpdateManifest::signed_payload(&value).unwrap();
    value["signature"] = STANDARD.encode(key().sign(&payload).to_bytes()).into();
    let pretty = serde_json::to_string_pretty(&value).unwrap();
    assert!(
        verify_manifest_signature(&value, &public_key())
            && verify_manifest_signature_bytes(pretty.as_bytes(), &public_key())
    );
    let other = SigningKey::from_bytes(&[9u8; 32]);
    let wrong_sig = STANDARD.encode(other.sign(unsigned.as_bytes()).to_bytes());
    let wrong_key = format!(
        "{{{},\"signature\":\"{wrong_sig}\"}}",
        &unsigned[1..unsigned.len() - 1]
    );
    let bad_version = sign_unsigned(&unsigned.replace("\"99.0.0\"", "\"99.0\""));
    let signature_invalid = "The update manifest signature is invalid.";
    let cases = [
        (tampered, signature_invalid),
        (wrong_key, signature_invalid),
        (unsigned, signature_invalid),
        (bad_version, "The update feed returned an invalid manifest."),
    ];
    for (body, expected) in cases {
        let service = signed_service(MockTransport::new().bytes(FEED, body.as_bytes()));
        let status = service.status(true).await;
        assert_eq!(
            (status.available, status.can_update, status.latest.is_none()),
            (false, false, true)
        );
        assert_eq!(status.error.as_deref(), Some(expected));
        assert_eq!(
            service.apply().await.unwrap_err().0,
            "No update is available."
        );
    }
}

#[test]
fn resolves_feed_and_asset_urls_with_override_and_safe_fallback() {
    let env = |key: &str| (key == "KOU_UPDATE_URL").then(|| " https://env.test/feed.json ".into());
    assert_eq!(
        resolve_update_feed_url_with(None, |_| None),
        DEFAULT_UPDATE_FEED_URL
    );
    assert_eq!(
        resolve_update_feed_url_with(None, |_| Some("  ".into())),
        DEFAULT_UPDATE_FEED_URL
    );
    assert_eq!(
        resolve_update_feed_url_with(None, env),
        "https://env.test/feed.json"
    );
    assert_eq!(
        resolve_update_feed_url_with(Some(" https://override.test/feed.json "), env),
        "https://override.test/feed.json"
    );
    unsafe { std::env::set_var("KOU_UPDATE_URL", "https://env.test/kou-update.json") };
    assert_eq!(
        resolve_update_feed_url(None),
        "https://env.test/kou-update.json"
    );
    unsafe { std::env::remove_var("KOU_UPDATE_URL") };
    assert_eq!(resolve_update_feed_url(None), DEFAULT_UPDATE_FEED_URL);
    assert_eq!(
        update_asset_url(
            DEFAULT_UPDATE_FEED_URL,
            "99.0.0",
            "kou-server-99.0.0.tar.gz"
        ),
        "https://updates.kouagent.dev/download/v99.0.0/kou-server-99.0.0.tar.gz"
    );
    assert_eq!(
        update_asset_url(FEED, "99.0.0", "kou-server-99.0.0.tar.gz"),
        ARCHIVE_URL
    );
    assert_eq!(
        update_asset_url("https://feed.test/releases/", "99.0.0", "k.tar.gz"),
        "https://feed.test/releases/k.tar.gz"
    );
    assert_eq!(
        update_asset_url(DEFAULT_UPDATE_FEED_URL, "99.0.0", "kou server 99.tar.gz"),
        "https://updates.kouagent.dev/download/v99.0.0/kou%20server%2099.tar.gz"
    );
    let asset = |file: &str| UpdateAsset {
        file: file.into(),
        sha256: "a".repeat(64),
        size: 1,
        deps_hash: None,
        node: None,
    };
    let manifest = UpdateManifest {
        version: "99.0.0".into(),
        desktop: Some(asset("desktop.zip")),
        server: Some(asset("server.tar.gz")),
        local_runtime: Some(asset("runtime.tar.gz")),
        ..Default::default()
    };
    assert_eq!(
        select_asset(&manifest, UpdateTarget::Desktop).unwrap().file,
        "desktop.zip"
    );
    assert_eq!(
        select_asset(&manifest, UpdateTarget::Server).unwrap().file,
        "server.tar.gz"
    );
    assert_eq!(
        select_asset(&manifest, UpdateTarget::LocalRuntime)
            .unwrap()
            .file,
        "runtime.tar.gz"
    );
    assert!(select_asset(&UpdateManifest::default(), UpdateTarget::Server).is_none());
    assert_eq!(UpdateTarget::for_server(), UpdateTarget::Server);
}

#[tokio::test]
async fn feed_failures_are_tolerated_and_unsupported_installs_opt_out() {
    let cases = [
        (
            Err(TransportError::Failed("network down".into())),
            "network down",
        ),
        (Err(TransportError::Timeout), "The update feed timed out."),
        (
            Ok(HttpResponse {
                status: 503,
                content_length: None,
                body: Vec::new(),
            }),
            "The update feed responded with status 503.",
        ),
        (
            Ok(HttpResponse {
                status: 200,
                content_length: Some(2),
                body: b"{}".to_vec(),
            }),
            "The update feed returned an invalid manifest.",
        ),
    ];
    for (response, expected) in cases {
        let service = signed_service(MockTransport::new().with_route(FEED, response));
        let status = service.status(true).await;
        assert_eq!(
            (
                status.available,
                status.can_update,
                status.latest.is_none(),
                status.state
            ),
            (false, false, true, UpdateState::Idle)
        );
        assert_eq!(status.error.as_deref(), Some(expected));
        assert_eq!(
            service.apply().await.unwrap_err().0,
            "No update is available."
        );
    }
    let (dir, base, _) = fixture();
    let mut env = BTreeMap::new();
    assert!(detect_server_layout_with_env(&base, &env).is_none());
    env.insert("KOU_SERVER_UPDATE".into(), "1".into());
    let layout = detect_server_layout_with_env(&base, &env).unwrap();
    assert_eq!(
        (layout.kind(), layout.base_dir()),
        ("app-dir", std::path::absolute(&base).unwrap().as_path())
    );
    let code = dir.path().join("code");
    fs::create_dir_all(&code).unwrap();
    let volume_env = BTreeMap::from([(
        "KOU_CODE_DIR".to_owned(),
        code.to_string_lossy().into_owned(),
    )]);
    assert_eq!(
        detect_server_layout_with_env(&base, &volume_env)
            .unwrap()
            .kind(),
        "code-volume"
    );
    let (body, _) = signed_manifest(ARCHIVE, "");
    let transport = MockTransport::new().bytes(FEED, body.as_bytes());
    let no_apply = signed_service(transport.clone());
    let status = no_apply.status(false).await;
    assert!(status.available && !status.can_update);
    assert_eq!(
        no_apply.apply().await.unwrap_err().0,
        "This instance cannot update itself."
    );
    let apply: ApplyFn = Arc::new(|_, _| Box::pin(async { Ok(()) }));
    let blocked = UpdateService::new(UpdateServiceOptions {
        current: Some("1.0.0".into()),
        feed_url: Some(FEED.into()),
        update_public_key: Some(public_key()),
        transport: Some(Arc::new(transport)),
        apply: Some(apply),
        can_apply: Some(Arc::new(|_| false)),
        ..Default::default()
    });
    assert!(blocked.status(false).await.available);
    assert_eq!(
        blocked.apply().await.unwrap_err().0,
        "This update cannot be applied automatically on this instance."
    );
    assert_eq!(blocked.status(false).await.state, UpdateState::Idle);
}

#[test]
fn compatibility_gates_refuse_incompatible_server_updates() {
    let (dir, base, _) = fixture();
    let code = dir.path().join("code");
    fs::create_dir_all(&code).unwrap();
    let layout = detect_server_layout_with_env(
        &base,
        &BTreeMap::from([("KOU_CODE_DIR".into(), code.to_string_lossy().into_owned())]),
    )
    .unwrap();
    let asset = |deps: Option<String>, node: Option<&str>| UpdateAsset {
        file: "k.tar.gz".into(),
        sha256: "a".repeat(64),
        size: 1,
        deps_hash: deps,
        node: node.map(str::to_owned),
    };
    let wrong = UpdateManifest {
        version: "99.0.0".into(),
        server: Some(asset(Some("b".repeat(64)), None)),
        ..Default::default()
    };
    assert_eq!(
        apply_failure(&Some(layout.clone()), &wrong, None).unwrap(),
        "This update needs a new Docker image."
    );
    let future = UpdateManifest {
        server: Some(asset(Some(lock_hash(LOCK)), Some("24.0.0"))),
        ..Default::default()
    };
    assert_eq!(
        apply_failure(&Some(layout), &future, Some("22.0.0")).unwrap(),
        "This update needs Node.js 24.0.0 or newer."
    );
    let app_layout = detect_server_layout_with_env(&base, &app_env()).unwrap();
    assert_eq!(
        apply_failure(&Some(app_layout), &wrong, None).unwrap(),
        "This update needs new dependencies installed."
    );
    assert_eq!(
        apply_failure(&None, &wrong, None).unwrap(),
        "This instance cannot update itself."
    );
}

#[tokio::test]
async fn rejects_downloads_with_wrong_hash_or_size_without_swapping() {
    let (feed_body, manifest) = signed_manifest(ARCHIVE, "");
    for bad in [&b"fake-server-archivX"[..], &b"fake"[..]] {
        let (_dir, base, data) = fixture();
        let transport = MockTransport::new()
            .bytes(FEED, feed_body.as_bytes())
            .bytes(ARCHIVE_URL, bad);
        let (install, mut exit_rx, report, mut report_rx) =
            channels(install_options(&base, &data, transport, app_env()));
        install.apply(manifest.clone(), report).unwrap();
        let message = tokio::time::timeout(Duration::from_secs(10), report_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(message, "The update download failed verification.");
        assert!(exit_rx.try_recv().is_err());
        assert_eq!(read(&base.join("src/index.ts")), "// old\n");
        assert!(
            !data.join("update/pending.json").exists() && !base.join(".update-99.0.0").exists()
        );
        assert!(
            !data
                .join("update/downloads/99.0.0-kou-server-99.0.0.tar.gz")
                .exists()
        );
    }
}

#[test]
fn extracts_server_packages_from_tar_gz_and_zip_and_rejects_unsafe_paths() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("server.tar.gz"), tar_gz(PAYLOAD)).unwrap();
    extract_archive(&dir.path().join("server.tar.gz"), &dir.path().join("tar")).unwrap();
    verify_payload(&dir.path().join("tar")).unwrap();
    assert_eq!(
        read(&dir.path().join("tar/src/index.ts")),
        "// new server\n"
    );
    fs::write(dir.path().join("server.zip"), zip_bytes(PAYLOAD)).unwrap();
    extract_archive(&dir.path().join("server.zip"), &dir.path().join("zip")).unwrap();
    verify_payload(&dir.path().join("zip")).unwrap();
    let mut builder = tar::Builder::new(GzEncoder::new(Vec::new(), Compression::default()));
    let mut header = tar::Header::new_gnu();
    header.set_entry_type(tar::EntryType::Regular);
    header.set_size(2);
    header.set_mode(0o644);
    header.as_mut_bytes()[..13].copy_from_slice(b"../escape.txt");
    header.set_cksum();
    builder.append(&header, &b"no"[..]).unwrap();
    fs::write(
        dir.path().join("unsafe.tar.gz"),
        builder.into_inner().unwrap().finish().unwrap(),
    )
    .unwrap();
    let error = extract_archive(
        &dir.path().join("unsafe.tar.gz"),
        &dir.path().join("unsafe"),
    )
    .unwrap_err();
    assert_eq!(error.0, "The update package contains unsafe paths.");
    assert!(!dir.path().join("escape.txt").exists());
}

#[tokio::test]
async fn stages_swaps_rolls_back_and_commits_a_healthy_boot() {
    let (_dir, base, data) = fixture();
    let archive = tar_gz(PAYLOAD);
    let extra = format!(",\"depsHash\":\"{}\"", lock_hash(LOCK));
    let (feed_body, manifest) = signed_manifest(&archive, &extra);
    let transport = MockTransport::new()
        .bytes(FEED, feed_body.as_bytes())
        .bytes(ARCHIVE_URL, &archive);
    let mut options = install_options(&base, &data, transport, app_env());
    let idle_calls = Arc::new(AtomicUsize::new(0));
    let idle_counter = idle_calls.clone();
    options.wait_for_idle = Some(Arc::new(move || {
        idle_counter.fetch_add(1, Ordering::SeqCst);
        Box::pin(async {})
    }));
    let (install, mut exit_rx, report, mut report_rx) = channels(options);
    assert_eq!(
        install.layout.as_ref().map(ServerLayout::kind),
        Some("app-dir")
    );
    assert!(install.can_apply(&manifest));
    install.apply(manifest.clone(), report).unwrap();
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(10), exit_rx.recv())
            .await
            .unwrap()
            .unwrap(),
        RESTART_CODE
    );
    assert_eq!(idle_calls.load(Ordering::SeqCst), 1);
    assert!(report_rx.try_recv().is_err());
    assert_eq!(
        (
            read(&base.join("src/index.ts")).as_str(),
            read(&base.join(".update-backup/src/index.ts")).as_str()
        ),
        ("// new server\n", "// old\n")
    );
    assert!(read(&base.join("package.json")).contains("99.0.0"));
    assert!(
        !base.join(".update-99.0.0").exists()
            && !data
                .join("update/downloads/99.0.0-kou-server-99.0.0.tar.gz")
                .exists()
    );
    let marker = pending_path(&data);
    let pending: serde_json::Value = serde_json::from_str(&read(&marker)).unwrap();
    assert_eq!(
        (pending["kind"].as_str(), pending["version"].as_str()),
        (Some("app-dir"), Some("99.0.0"))
    );
    let target = base.join("src").to_string_lossy().into_owned();
    assert!(
        pending["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["target"].as_str() == Some(&target) && item["hadBackup"] == true)
    );
    assert!(
        !rollback_pending(&data, true).unwrap(),
        "a complete swap boots first"
    );
    let backup_dir = data.join("backups");
    fs::create_dir_all(&backup_dir).unwrap();
    let snapshot = "kou-v1-2026-01-01T00-00-00-000Z.db";
    let db = rusqlite::Connection::open(backup_dir.join(snapshot)).unwrap();
    db.execute_batch("CREATE TABLE marker(value TEXT); INSERT INTO marker VALUES('before'); PRAGMA user_version=1;").unwrap();
    drop(db);
    let mut pending_value: serde_json::Value = serde_json::from_str(&read(&marker)).unwrap();
    pending_value["databaseBackup"] = serde_json::Value::String(snapshot.to_owned());
    fs::write(&marker, pending_value.to_string()).unwrap();
    assert!(rollback_pending(&data, false).unwrap());
    assert_eq!(
        (
            read(&base.join("src/index.ts")).as_str(),
            read(&base.join("package.json")).as_str()
        ),
        ("// old\n", r#"{"version":"1.0.0"}"#)
    );
    assert!(!base.join(".update-backup").exists() && !marker.exists());
    let result: serde_json::Value =
        serde_json::from_str(&read(&data.join("update/last-result.json"))).unwrap();
    assert_eq!(
        (result["version"].as_str(), result["error"].as_str()),
        (Some("99.0.0"), Some("The updated server did not start."))
    );
    let restored = rusqlite::Connection::open(data.join("kou.db")).unwrap();
    let (marker_value, user_version): (String, i64) = (
        restored
            .query_row("SELECT value FROM marker", [], |row| row.get(0))
            .unwrap(),
        restored
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap(),
    );
    assert_eq!((marker_value.as_str(), user_version), ("before", 1));
    assert!(!rollback_pending(&data, false).unwrap());
    let transport = MockTransport::new()
        .bytes(FEED, feed_body.as_bytes())
        .bytes(ARCHIVE_URL, &archive);
    let (install, mut exit_rx, report, _report_rx) =
        channels(install_options(&base, &data, transport, app_env()));
    install.apply(manifest, report).unwrap();
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(10), exit_rx.recv())
            .await
            .unwrap()
            .unwrap(),
        RESTART_CODE
    );
    assert!(marker.exists() && data.join("update/last-result.json").exists());
    mark_update_healthy(&data, "1.0.0");
    assert!(marker.exists());
    mark_update_healthy(&data, "99.0.0");
    assert!(
        !marker.exists()
            && !base.join(".update-backup").exists()
            && !data.join("update/last-result.json").exists()
    );
    assert_eq!(read(&base.join("src/index.ts")), "// new server\n");
}

#[tokio::test]
async fn refuses_incomplete_packages_without_touching_the_installation() {
    let (_dir, base, data) = fixture();
    let payload: Vec<(&str, &str)> = PAYLOAD
        .iter()
        .copied()
        .filter(|(path, _)| *path != "packages/protocol/dist/index.js")
        .collect();
    let archive = tar_gz(&payload);
    let (feed_body, manifest) = signed_manifest(&archive, "");
    let transport = MockTransport::new()
        .bytes(FEED, feed_body.as_bytes())
        .bytes(ARCHIVE_URL, &archive);
    let (install, mut exit_rx, report, mut report_rx) =
        channels(install_options(&base, &data, transport, app_env()));
    install.apply(manifest, report).unwrap();
    let message = tokio::time::timeout(Duration::from_secs(10), report_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(message, "The update package is incomplete.");
    assert!(exit_rx.try_recv().is_err());
    assert_eq!(read(&base.join("src/index.ts")), "// old\n");
    assert!(!base.join(".update-99.0.0").exists() && !data.join("update/pending.json").exists());
    assert!(
        !data
            .join("update/downloads/99.0.0-kou-server-99.0.0.tar.gz")
            .exists()
    );
}
