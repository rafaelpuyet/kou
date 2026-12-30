// Usage ledger and anonymous telemetry: tolerant JSONL appends/reads, local-day aggregates,
// opt-out persistence and the install/heartbeat/usage payloads over a fake transport.
use std::fs;
use std::future::Future;
use std::io::Write;
use std::path::Path;
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use chrono::{DateTime, FixedOffset, Local, TimeZone, Utc};
use kou::telemetry::{
    Clock, DEFAULT_TELEMETRY_URL, SharedTransport, TelemetryOptions, TelemetryService,
    TelemetryTransport, node_platform,
};
use kou::usage::{
    SummaryOptions, UsageEntry, UsageOrigin, UsageOutcome, UsageTotals, append_usage, local_day,
    read_usage_entries, read_usage_since, summarize_usage,
};
use serde_json::{Value, json};
use tempfile::TempDir;
fn entry(day: &str, provider: &str, model: &str) -> UsageEntry {
    UsageEntry {
        at: format!("{day}T12:00:00.000Z"),
        day: day.to_owned(),
        origin: UsageOrigin::Chat,
        session_id: None,
        routine_name: None,
        provider: provider.to_owned(),
        model: model.to_owned(),
        outcome: UsageOutcome::Ok,
        error_class: None,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
    }
}

fn summary_options(
    now: DateTime<Local>,
    names: &[(&str, &str)],
    entries: Option<Vec<UsageEntry>>,
) -> SummaryOptions {
    let session_names = names
        .iter()
        .map(|(id, name)| ((*id).to_owned(), (*name).to_owned()));
    SummaryOptions {
        now: Some(now),
        session_names: session_names.collect(),
        entries,
    }
}

#[test]
fn the_ledger_appends_reads_and_summarizes_by_window() {
    let dir = TempDir::new().unwrap();
    let mut chat = entry("2026-01-10", "acme", "m1");
    chat.session_id = Some("s1".into());
    (
        chat.input_tokens,
        chat.output_tokens,
        chat.cache_read_tokens,
        chat.cache_write_tokens,
    ) = (100, 20, 5, 2);
    append_usage(dir.path(), &chat);

    let mut routine = entry("2026-01-10", "acme", "m1");
    routine.origin = UsageOrigin::Routine;
    routine.routine_name = Some("daily".into());
    routine.outcome = UsageOutcome::Error;
    routine.error_class = Some("rate_limit".into());
    append_usage(dir.path(), &routine);

    let mut other = entry("2026-01-09", "other", "n1");
    other.session_id = Some("s2".into());
    (other.input_tokens, other.output_tokens) = (10, 5);
    append_usage(dir.path(), &other);

    let mut system = entry("2026-01-01", "other", "n1");
    system.origin = UsageOrigin::System;
    system.input_tokens = 999;
    append_usage(dir.path(), &system);

    let ledger = dir.path().join("usage.jsonl");
    let mut raw = fs::OpenOptions::new().append(true).open(&ledger).unwrap();
    writeln!(raw, "not json").unwrap();
    writeln!(raw, "{{\"at\":\"torn").unwrap();
    writeln!(raw, "{{\"provider\":\"acme\"}}").unwrap();
    drop(raw);
    let entries = read_usage_entries(dir.path());
    assert_eq!(entries.len(), 4);
    assert_eq!(entries[1].routine_name.as_deref(), Some("daily"));

    let now = Local.with_ymd_and_hms(2026, 1, 10, 12, 0, 0).unwrap();
    let week = summarize_usage(
        dir.path(),
        7,
        &summary_options(now, &[("s1", "Work")], None),
    );
    assert_eq!(
        (week.from.as_deref(), week.to.as_str()),
        (Some("2026-01-04"), "2026-01-10")
    );
    assert_eq!(
        week.totals,
        UsageTotals {
            requests: 3,
            ok: 2,
            failed: 1,
            input_tokens: 110,
            output_tokens: 25,
            cache_read_tokens: 5,
            cache_write_tokens: 2,
        }
    );
    let days: Vec<_> = week
        .by_day
        .iter()
        .map(|r| (r.day.as_str(), r.totals.requests))
        .collect();
    assert_eq!(days, vec![("2026-01-09", 1), ("2026-01-10", 2)]);
    let pairs: Vec<_> = week
        .by_provider_model
        .iter()
        .map(|r| (r.provider.as_str(), r.model.as_str(), r.totals.requests))
        .collect();
    assert_eq!(pairs, vec![("acme", "m1", 2), ("other", "n1", 1)]);
    let routines: Vec<_> = week
        .by_routine
        .iter()
        .map(|r| (r.name.as_str(), r.totals.failed))
        .collect();
    assert_eq!(routines, vec![("daily", 1)]);
    let sessions: Vec<_> = week
        .by_session
        .iter()
        .map(|r| (r.session_id.as_str(), r.name.as_str(), r.totals.requests))
        .collect();
    assert_eq!(sessions, vec![("s2", "s2", 1), ("s1", "Work", 1)]);
    let origins: Vec<_> = week
        .by_origin
        .iter()
        .map(|r| (r.origin, r.totals.requests))
        .collect();
    assert_eq!(
        origins,
        vec![(UsageOrigin::Chat, 2), (UsageOrigin::Routine, 1)]
    );

    let mut mixed = Vec::new();
    let cases = [
        (Some("s1"), "m1"),
        (Some("s1"), "m2"),
        (Some("s2"), "m1"),
        (Some("s1"), "m1"),
        (None, "m1"),
    ];
    for (session, model) in cases {
        let mut item = entry("2026-01-10", "acme", model);
        item.session_id = session.map(str::to_owned);
        mixed.push(item);
    }
    let crossed = summarize_usage(dir.path(), 0, &summary_options(now, &[], Some(mixed)));
    let rows: Vec<_> = crossed
        .by_session_model
        .iter()
        .map(|r| (r.name.as_str(), r.model.as_str(), r.totals.requests))
        .collect();
    assert_eq!(
        rows,
        vec![("s1", "m1", 2), ("s1", "m2", 1), ("s2", "m1", 1)]
    );
    let month = summarize_usage(dir.path(), 30, &summary_options(now, &[], None));
    assert_eq!(
        (month.totals.requests, month.from.as_deref()),
        (4, Some("2025-12-12"))
    );
    let all = summarize_usage(dir.path(), 0, &summary_options(now, &[], None));
    assert_eq!((all.from, all.totals.requests), (None, 4));

    let before = read_usage_since(dir.path(), 0);
    assert_eq!(before.entries.len(), 4);
    let mut delta = entry("2026-01-10", "new", "delta");
    delta.input_tokens = 7;
    append_usage(dir.path(), &delta);
    let after = read_usage_since(dir.path(), before.next_offset);
    assert_eq!(
        (after.entries.len(), after.entries[0].provider.as_str()),
        (1, "new")
    );
    assert!(after.next_offset > before.next_offset);

    let mut legacy = entry("", "acme", "m1");
    legacy.at = "2026-01-10T12:00:00.000Z".into();
    append_usage(dir.path(), &legacy);
    let fallback = read_usage_entries(dir.path()).pop().unwrap();
    let parsed_at = DateTime::parse_from_rfc3339(&fallback.at).unwrap();
    assert_eq!(fallback.day, local_day(&parsed_at.with_timezone(&Local)));

    let offset = fs::metadata(&ledger).unwrap().len();
    let mut raw = fs::OpenOptions::new().append(true).open(&ledger).unwrap();
    write!(raw, "{{\"day\":\"2026-01-10\"").unwrap();
    drop(raw);
    let partial = read_usage_since(dir.path(), offset);
    assert!(partial.entries.is_empty());
    assert_eq!(
        (partial.next_offset, partial.start_offset),
        (offset, offset)
    );

    let blocker = dir.path().join("blocked");
    fs::write(&blocker, "not a directory").unwrap();
    append_usage(&blocker, &chat);
    assert!(read_usage_entries(&blocker).is_empty());
}

#[test]
fn local_day_uses_the_timezone_calendar_date() {
    let local = Local.with_ymd_and_hms(2026, 1, 10, 23, 30, 0).unwrap();
    assert_eq!(local_day(&local), "2026-01-10");
    let instant = DateTime::parse_from_rfc3339("2026-01-11T01:30:00Z").unwrap();
    let west = instant.with_timezone(&FixedOffset::west_opt(3 * 3600).unwrap());
    assert_eq!(local_day(&west), "2026-01-10");
    let east = instant.with_timezone(&FixedOffset::east_opt(2 * 3600).unwrap());
    assert_eq!(local_day(&east), "2026-01-11");
}

const AT: &str = "2026-02-03T04:05:06.000Z";

fn fixed_now() -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(AT)
        .unwrap()
        .with_timezone(&Utc)
}

#[derive(Clone, Default)]
struct FakeTransport {
    calls: Arc<Mutex<Vec<(String, Value)>>>,
    error: Option<String>,
}

impl FakeTransport {
    fn ok() -> Self {
        Self::default()
    }
    fn failing(message: &str) -> Self {
        FakeTransport {
            error: Some(message.to_owned()),
            ..Self::default()
        }
    }
    fn calls(&self) -> Vec<(String, Value)> {
        self.calls.lock().unwrap().clone()
    }
}

impl TelemetryTransport for FakeTransport {
    fn post<'a>(
        &'a self,
        url: &'a str,
        payload: &'a Value,
    ) -> Pin<Box<dyn Future<Output = Result<u16, String>> + Send + 'a>> {
        let calls = Arc::clone(&self.calls);
        let url = url.to_owned();
        let payload = payload.clone();
        let error = self.error.clone();
        Box::pin(async move {
            if let Some(message) = error {
                return Err(message);
            }
            calls.lock().unwrap().push((url, payload));
            Ok(200)
        })
    }
}

fn service_options(
    dir: &Path,
    transport: Arc<FakeTransport>,
    env: &[(&str, &str)],
) -> TelemetryOptions {
    let clock: Clock = Arc::new(fixed_now);
    let transport: SharedTransport = transport;
    let mut options = TelemetryOptions::new(dir);
    options.transport = Some(transport);
    options.now = Some(clock);
    let env = env
        .iter()
        .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()));
    options.env = Some(env.collect());
    options
}

fn read_state(dir: &Path) -> Value {
    serde_json::from_str(&fs::read_to_string(dir.join("telemetry.json")).unwrap()).unwrap()
}

#[tokio::test]
async fn telemetry_sends_install_heartbeat_and_aggregated_usage() {
    let dir = TempDir::new().unwrap();
    let mut chat = entry("2026-02-03", "acme", "m1");
    chat.at = AT.into();
    chat.session_id = Some("session-secret".into());
    (
        chat.input_tokens,
        chat.output_tokens,
        chat.cache_read_tokens,
        chat.cache_write_tokens,
    ) = (100, 20, 4, 2);
    append_usage(dir.path(), &chat);

    let mut routine = entry("2026-02-03", "acme", "m1");
    routine.at = AT.into();
    routine.origin = UsageOrigin::Routine;
    routine.routine_name = Some("daily-routine".into());
    routine.outcome = UsageOutcome::Error;
    routine.input_tokens = 50;
    append_usage(dir.path(), &routine);

    let mut other = entry("2026-02-03", "other", "n1");
    other.at = AT.into();
    other.origin = UsageOrigin::System;
    (other.input_tokens, other.output_tokens) = (10, 5);
    append_usage(dir.path(), &other);

    let transport = Arc::new(FakeTransport::ok());
    let mut options = service_options(dir.path(), transport.clone(), &[]);
    options.version = Some("9.9.9".into());
    options.language = Some("es-AR".into());
    options.os = Some("testos".into());
    let service = TelemetryService::new(options);
    service.run_once().await;

    let calls = transport.calls();
    assert_eq!(calls.len(), 3);
    assert!(calls.iter().all(|(url, _)| url == DEFAULT_TELEMETRY_URL));
    let install_id = service.snapshot().install_id;
    assert_eq!(
        calls[0].1,
        json!({"type": "install", "installId": install_id.as_str(), "version": "9.9.9", "language": "es-AR", "os": "testos", "at": AT})
    );
    assert_eq!(
        calls[1].1,
        json!({"type": "heartbeat", "installId": install_id.as_str(), "version": "9.9.9", "language": "es-AR", "os": "testos", "at": AT})
    );
    assert_eq!(
        calls[2].1,
        json!({
            "type": "usage", "installId": install_id.as_str(), "version": "9.9.9", "at": AT, "fromOffset": 0,
            "entries": [
                {"provider": "acme", "model": "m1", "requests": 2, "ok": 1, "failed": 1, "inputTokens": 150, "outputTokens": 20, "cacheReadTokens": 4, "cacheWriteTokens": 2},
                {"provider": "other", "model": "n1", "requests": 1, "ok": 1, "failed": 0, "inputTokens": 10, "outputTokens": 5, "cacheReadTokens": 0, "cacheWriteTokens": 0},
            ],
        })
    );
    let usage_text = calls[2].1.to_string();
    assert!(!usage_text.contains("session-secret"));
    assert!(!usage_text.contains("daily-routine"));
    assert!(!usage_text.contains("\"origin\""));
    let snapshot = service.snapshot();
    assert_eq!(snapshot.install_sent, Some(true));
    assert_eq!(snapshot.last_heartbeat_at.as_deref(), Some(AT));
    let first_offset = snapshot.usage_offset.unwrap();
    assert!(first_offset > 0);
    let saved = read_state(dir.path());
    assert_eq!(saved["installSent"], true);
    assert_eq!(saved["lastHeartbeatAt"], AT);
    assert_eq!(saved["usageOffset"], first_offset);
    assert!(!saved.to_string().contains("session"));

    let mut fourth = entry("2026-02-03", "other", "n1");
    fourth.at = AT.into();
    fourth.input_tokens = 7;
    append_usage(dir.path(), &fourth);
    service.run_once().await;
    let calls = transport.calls();
    assert_eq!(calls.len(), 5);
    assert_eq!(calls[3].1["type"], "heartbeat");
    assert_eq!(calls[4].1["fromOffset"], first_offset);
    assert_eq!(
        calls[4].1["entries"],
        json!([{"provider": "other", "model": "n1", "requests": 1, "ok": 1, "failed": 0, "inputTokens": 7, "outputTokens": 0, "cacheReadTokens": 0, "cacheWriteTokens": 0}])
    );
}

#[tokio::test]
async fn blank_or_off_url_sends_nothing_and_persists_an_install_id() {
    let dir = TempDir::new().unwrap();
    let transport = Arc::new(FakeTransport::ok());
    let service = TelemetryService::new(service_options(
        dir.path(),
        transport.clone(),
        &[("KOU_TELEMETRY_URL", "  ")],
    ));
    service.run_once().await;
    assert!(transport.calls().is_empty());
    let saved = read_state(dir.path());
    assert_eq!(saved["enabled"], true);
    let install_id = saved["installId"].as_str().unwrap();
    assert_eq!(install_id.len(), 36);
    assert!(
        install_id
            .chars()
            .all(|ch| ch.is_ascii_hexdigit() || ch == '-')
    );
    assert!(!dir.path().join("usage.jsonl").exists());

    let off_transport = Arc::new(FakeTransport::ok());
    let off = TelemetryService::new(service_options(
        dir.path(),
        off_transport.clone(),
        &[("KOU_TELEMETRY_URL", " off ")],
    ));
    off.run_once().await;
    assert!(off_transport.calls().is_empty());
}

#[tokio::test]
async fn opt_out_never_sends_usage_recorded_while_off_and_corrupt_state_stays_off() {
    let dir = TempDir::new().unwrap();
    let url_env = [("KOU_TELEMETRY_URL", "https://telemetry.example.test/ingest")];
    let transport = Arc::new(FakeTransport::ok());
    let service = TelemetryService::new(service_options(dir.path(), transport.clone(), &url_env));
    service.set_enabled(false);
    let mut off_entry = entry("2026-02-03", "acme", "while-off");
    off_entry.input_tokens = 12;
    append_usage(dir.path(), &off_entry);
    service.set_enabled(true);
    service.run_once().await;
    let mut on_entry = entry("2026-02-03", "acme", "while-on");
    on_entry.input_tokens = 3;
    append_usage(dir.path(), &on_entry);
    service.run_once().await;

    let usage_models: Vec<String> = transport
        .calls()
        .iter()
        .filter(|(_, payload)| payload["type"] == "usage")
        .flat_map(|(_, payload)| {
            let entries = payload["entries"].as_array().unwrap();
            entries
                .iter()
                .map(|entry| entry["model"].as_str().unwrap().to_owned())
                .collect::<Vec<_>>()
        })
        .collect();
    assert_eq!(usage_models, vec!["while-on"]);
    assert!(
        fs::read_to_string(dir.path().join("usage.jsonl"))
            .unwrap()
            .contains("while-off")
    );

    fs::write(dir.path().join("telemetry.json"), "").unwrap();
    let sent = transport.calls().len();
    let corrupt_transport = Arc::new(FakeTransport::ok());
    let reopened = TelemetryService::new(service_options(
        dir.path(),
        corrupt_transport.clone(),
        &url_env,
    ));
    assert!(!reopened.enabled());
    reopened.run_once().await;
    assert!(corrupt_transport.calls().is_empty());
    assert_eq!(transport.calls().len(), sent);
}

#[tokio::test]
async fn failed_network_keeps_install_and_offset_and_persisted_toggle_wins() {
    let dir = TempDir::new().unwrap();
    let mut item = entry("2026-02-03", "acme", "m1");
    item.input_tokens = 12;
    append_usage(dir.path(), &item);
    let url_env = [("KOU_TELEMETRY_URL", "https://telemetry.example.test/ingest")];
    let service = TelemetryService::new(service_options(
        dir.path(),
        Arc::new(FakeTransport::failing("connect ECONNREFUSED")),
        &url_env,
    ));
    service.run_once().await;
    let after = service.snapshot();
    assert_eq!(
        (
            after.install_sent,
            after.usage_offset,
            after.last_heartbeat_at
        ),
        (None, None, None)
    );

    service.set_enabled(false);
    let stored = read_state(dir.path());
    assert_eq!(stored["enabled"], false);
    assert!(stored.get("installSent").is_none());
    assert!(stored.get("usageOffset").is_none());

    let spy = Arc::new(FakeTransport::ok());
    let reopened = TelemetryService::new(service_options(dir.path(), spy.clone(), &url_env));
    assert!(!reopened.enabled());
    reopened.run_once().await;
    assert!(spy.calls().is_empty(), "disabled telemetry sends nothing");
    reopened.set_enabled(true);
    reopened.run_once().await;
    let calls = spy.calls();
    assert!(!calls.is_empty(), "enabling applies live");
    assert!(reopened.snapshot().enabled);
    assert_eq!(calls[0].1["os"], node_platform());
    assert_eq!(calls[0].1["language"], "en");
    assert_eq!(calls[0].1["version"], env!("CARGO_PKG_VERSION"));
    assert_eq!(read_state(dir.path())["enabled"], true);
}
