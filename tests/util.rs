// Shared utilities: dotenv loading, logger levels/redaction/rotation, hashing, media types,
// temporal brackets, text helpers, product version and KOU_PROVIDERS parsing.
use std::fs;
use std::sync::Mutex;

use chrono::{TimeZone, Utc};
use kou::llm::keyed_providers::clear_keyed_providers;
use kou::session::{TranscriptMessage, TranscriptRole};
use kou::util::env::{keyed_providers_from_env, load_dotenv, parse_dotenv};
use kou::util::logger::{self, Level};
use kou::util::text::{
    LineEnding, clip, clip_words, detect_line_ending, environment_line_ending, one_line,
    strip_ansi, with_line_ending,
};
use kou::util::{hash, media_type, temporal, version};
use tempfile::TempDir;

static GLOBAL_LOCK: Mutex<()> = Mutex::new(());

fn lock() -> std::sync::MutexGuard<'static, ()> {
    GLOBAL_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[test]
fn dotenv_parses_quotes_exports_comments_and_does_not_override_present_variables() {
    let parsed = parse_dotenv(
        "# comment\nFOO=bar\nQUOTED=\"hello world\"\nSINGLE='literal # kept'\n\
         export EXPORTED=value\nINLINE=value # trailing\nexport EMPTY=\n\
         ESCAPED=\"line\\nnext\\\"quote\"\n",
    );
    let map: std::collections::BTreeMap<_, _> = parsed.into_iter().collect();
    assert_eq!(map.get("FOO").map(String::as_str), Some("bar"));
    assert_eq!(map.get("QUOTED").map(String::as_str), Some("hello world"));
    assert_eq!(
        map.get("SINGLE").map(String::as_str),
        Some("literal # kept")
    );
    assert_eq!(map.get("EXPORTED").map(String::as_str), Some("value"));
    assert_eq!(map.get("INLINE").map(String::as_str), Some("value"));
    assert_eq!(map.get("EMPTY").map(String::as_str), Some(""));
    assert_eq!(
        map.get("ESCAPED").map(String::as_str),
        Some("line\nnext\"quote")
    );

    let dir = TempDir::new().unwrap();
    fs::write(
        dir.path().join(".env"),
        "KOU_UTIL_DOTENV_LOADED=from_file\nKOU_UTIL_DOTENV_KEPT=from_file\n",
    )
    .unwrap();
    unsafe { std::env::set_var("KOU_UTIL_DOTENV_KEPT", "from_process") };
    let loaded = load_dotenv(dir.path());
    assert_eq!(
        std::env::var("KOU_UTIL_DOTENV_LOADED").as_deref(),
        Ok("from_file")
    );
    assert_eq!(
        std::env::var("KOU_UTIL_DOTENV_KEPT").as_deref(),
        Ok("from_process")
    );
    assert!(
        loaded
            .iter()
            .any(|(key, value)| key == "KOU_UTIL_DOTENV_LOADED" && value == "from_file")
    );
    assert!(!loaded.iter().any(|(key, _)| key == "KOU_UTIL_DOTENV_KEPT"));
    unsafe {
        std::env::remove_var("KOU_UTIL_DOTENV_LOADED");
        std::env::remove_var("KOU_UTIL_DOTENV_KEPT");
    }
}

#[test]
fn logger_filters_by_level_redacts_secrets_writes_the_file_and_rotates() {
    let _guard = lock();
    let previous_level = std::env::var("LOG_LEVEL").ok();
    unsafe { std::env::set_var("LOG_LEVEL", "debug") };
    let dir = TempDir::new().unwrap();
    logger::init(dir.path());
    logger::info("hello sk-abcdefghijklmnopqrstuvwx");
    logger::debug("debug-visible");
    logger::warn(
        "apiKey=supersecretvalue Bearer abcdefgh1234 contact user@example.com \
         https://user:pass@example.test/x token=12345678",
    );
    let path = dir.path().join("logs").join("agent.log");
    let content = fs::read_to_string(&path).unwrap();
    assert!(content.contains("INFO hello [REDACTED]"));
    assert!(content.contains("DEBUG debug-visible"));
    assert!(content.contains("WARN [REDACTED]"));
    assert!(content.contains("[REDACTED]example.test/x"));
    for secret in [
        "sk-abcdefghijklmnopqrstuvwx",
        "apiKey=supersecretvalue",
        "abcdefgh1234",
        "user@example.com",
        "user:pass",
        "12345678",
    ] {
        assert!(!content.contains(secret), "secret leaked: {secret}");
    }

    logger::set_level(Level::Info);
    logger::debug("hidden-debug");
    let content = fs::read_to_string(&path).unwrap();
    assert!(!content.contains("hidden-debug"));
    assert_eq!(
        logger::redact_secrets("key sk-abcdefghijklmnopqrstuvwx mail a@b.co"),
        "key [REDACTED] mail a@b.co"
    );
    assert!(
        logger::redact("mail a@b.co https://u:p@host.test/x").contains("[REDACTED]host.test/x")
    );

    let rotate = TempDir::new().unwrap();
    let logs = rotate.path().join("logs");
    fs::create_dir_all(&logs).unwrap();
    fs::write(logs.join("agent.log"), vec![b'x'; 5 * 1024 * 1024 + 1]).unwrap();
    logger::configure_logging(Some(rotate.path()), None, Some("info"));
    logger::info("after-rotation-unique");
    let backup = logs.join("agent.log.1");
    assert!(fs::metadata(&backup).unwrap().len() > 5 * 1024 * 1024);
    let fresh = fs::read_to_string(logs.join("agent.log")).unwrap();
    assert!(fresh.contains("after-rotation-unique"));
    assert!(fresh.len() < 2048);

    logger::set_level(Level::Info);
    match previous_level {
        Some(value) => unsafe { std::env::set_var("LOG_LEVEL", value) },
        None => unsafe { std::env::remove_var("LOG_LEVEL") },
    }
}

#[test]
fn hashing_media_types_version_and_text_helpers_match_the_contract() {
    assert_eq!(
        hash::sha256_hex("abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    assert_eq!(
        hash::sha256_hex(""),
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );

    let cases = [
        ("a.jpg", "image/jpeg"),
        ("a.JPEG", "image/jpeg"),
        ("a.png", "image/png"),
        ("a.webp", "image/webp"),
        ("a.gif", "image/gif"),
        ("a.heic", "image/heic"),
        ("a.mp3", "audio/mpeg"),
        ("a.ogg", "audio/ogg"),
        ("a.oga", "audio/ogg"),
        ("a.opus", "audio/ogg"),
        ("a.m4a", "audio/mp4"),
        ("a.aac", "audio/aac"),
        ("a.wav", "audio/wav"),
        ("a.mp4", "video/mp4"),
        ("a.mov", "video/quicktime"),
        ("a.pdf", "application/pdf"),
        ("a.txt", "text/plain; charset=utf-8"),
        ("a.md", "text/markdown; charset=utf-8"),
        ("a.json", "application/json; charset=utf-8"),
        ("a.bin", "application/octet-stream"),
        ("noext", "application/octet-stream"),
    ];
    for (name, expected) in cases {
        assert_eq!(media_type::media_type(name), expected, "{name}");
    }

    assert_eq!(version::PRODUCT_VERSION, env!("CARGO_PKG_VERSION"));

    assert_eq!(strip_ansi("\x1b[31mred\x1b[0m"), "red");
    assert_eq!(
        detect_line_ending("\r\n\r\n", LineEnding::Lf),
        LineEnding::Crlf
    );
    assert_eq!(detect_line_ending("\n\n", LineEnding::Crlf), LineEnding::Lf);
    assert_eq!(
        detect_line_ending("abc", LineEnding::Crlf),
        LineEnding::Crlf
    );
    assert_eq!(
        environment_line_ending(),
        if cfg!(windows) {
            LineEnding::Crlf
        } else {
            LineEnding::Lf
        }
    );
    assert_eq!(
        with_line_ending("a\r\nb\nc\rd", LineEnding::Lf),
        "a\nb\nc\rd"
    );
    assert_eq!(
        with_line_ending("a\r\nb\nc\rd", LineEnding::Crlf),
        "a\r\nb\r\nc\rd"
    );
    assert_eq!(one_line(" a\n\t b  c "), "a b c");
    assert_eq!(clip("abcdef", 4), "abc…");
    assert_eq!(clip("abc", 4), "abc");
    assert_eq!(clip_words("hello world again", 10), "hello…");
    assert_eq!(clip_words("hello", 10), "hello");
    assert_eq!(clip_words("hello", 0), "");
    assert_eq!(clip_words("hello", 1), "…");
}

#[test]
fn temporal_brackets_measure_the_gap_since_the_last_sent_message() {
    assert_eq!(temporal::format_stamp(None), "");
    assert_eq!(temporal::format_stamp(Some("not a date")), "");
    assert_eq!(temporal::format_gap(0), "0m");
    assert_eq!(temporal::format_gap(-5_000), "0m");
    assert_eq!(temporal::format_gap(12 * 60_000), "12m");
    assert_eq!(temporal::format_gap((9 * 60 + 40) * 60_000), "9h 40m");
    assert_eq!(temporal::format_gap(24 * 60 * 60_000), "1d");
    assert_eq!(temporal::format_gap(26 * 60 * 60_000), "1d 2h");

    assert_eq!(temporal::later_of(None, None), None);
    assert_eq!(
        temporal::later_of(Some("  "), Some(" 2026-01-02T00:00:00Z ")),
        Some("2026-01-02T00:00:00Z".to_owned())
    );
    assert_eq!(
        temporal::later_of(Some("2026-01-01T00:00:00Z"), Some("2026-01-02T00:00:00Z")),
        Some("2026-01-02T00:00:00Z".to_owned())
    );

    let user = TranscriptMessage::new(TranscriptRole::User, "hi");
    let mut assistant = TranscriptMessage::new(TranscriptRole::Assistant, "hello");
    assistant.at = Some("2026-01-06T09:30:00Z".to_owned());
    assert_eq!(
        temporal::last_sent_at(&[user, assistant.clone()]),
        Some("2026-01-06T09:30:00Z".to_owned())
    );

    let now = Utc.with_ymd_and_hms(2026, 1, 6, 12, 0, 0).unwrap();
    let with_previous = temporal::opening_when(Some("2026-01-06T09:30:00Z"), now);
    assert!(with_previous.contains(" — 2h 30m since the last message with the user"));
    assert_eq!(
        temporal::format_stamp(Some("2026-01-06T12:00:00Z")),
        with_previous.split(" — ").next().unwrap()
    );
    let started = temporal::opening_when(None, now);
    assert!(started.ends_with(" — conversation started"));

    let dir = TempDir::new().unwrap();
    let transcript = temporal::transcript_when(dir.path(), "default", now);
    assert!(transcript.contains("no earlier message with the user"));
}

#[test]
fn kou_providers_parses_the_startup_list_and_removes_the_variable() {
    let _guard = lock();
    clear_keyed_providers();
    let previous = std::env::var("KOU_PROVIDERS").ok();
    unsafe {
        std::env::set_var(
            "KOU_PROVIDERS",
            r#"[{"provider":"typed","label":"  Main  ","baseURL":"https://api.example.test/v1/","apiKey":"sk-typed-value","api":"openai-completions"},{"provider":"local-gateway","baseURL":"https://gateway.example.test/v1"}]"#,
        );
    }
    let providers = keyed_providers_from_env();
    assert_eq!(providers.len(), 2);
    assert_eq!(providers[0].provider, "typed");
    assert_eq!(providers[0].label.as_deref(), Some("Main"));
    assert_eq!(providers[0].base_url, "https://api.example.test/v1");
    assert_eq!(providers[0].api_key, "sk-typed-value");
    assert_eq!(providers[0].api, "openai-completions");
    assert_eq!(providers[1].provider, "local-gateway");
    assert_eq!(providers[1].label, None);
    assert_eq!(providers[1].api_key, "");
    assert!(
        std::env::var("KOU_PROVIDERS").is_err(),
        "the variable is taken out of the environment"
    );

    assert!(kou::util::env::keyed_providers_from_raw(Some("not json")).is_empty());
    assert!(
        kou::util::env::keyed_providers_from_raw(Some(
            r#"[{"provider":"openai","baseURL":"https://api.openai.com/v1"}]"#
        ))
        .is_empty()
    );
    clear_keyed_providers();
    match previous {
        Some(value) => unsafe { std::env::set_var("KOU_PROVIDERS", value) },
        None => unsafe { std::env::remove_var("KOU_PROVIDERS") },
    }
}
