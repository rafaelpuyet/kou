//! Anonymous telemetry: install and heartbeat events plus aggregated usage deltas. Usage
//! recorded while telemetry is off advances the offset without being sent.
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use chrono::{DateTime, SecondsFormat, Utc};
use serde::Serialize;
use serde_json::{Value, json};

use super::state::{TelemetryState, read_telemetry_state, write_telemetry_state};
use super::transport::{HttpTransport, TelemetryTransport};
use crate::usage::{UsageEntry, UsageOutcome, read_usage_since};

pub const DEFAULT_TELEMETRY_URL: &str = "https://telemetry.kouagent.dev/v1/ingest";
const DEFAULT_INTERVAL: Duration = Duration::from_secs(60 * 60);
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_LANGUAGE_LEN: usize = 35;

pub type Clock = Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>;
pub type SharedTransport = Arc<dyn TelemetryTransport>;

pub struct TelemetryOptions {
    pub data_dir: PathBuf,
    pub transport: Option<SharedTransport>,
    pub now: Option<Clock>,
    pub env: Option<HashMap<String, String>>,
    pub interval: Option<Duration>,
    pub version: Option<String>,
    pub language: Option<String>,
    pub os: Option<String>,
    pub timeout: Option<Duration>,
}

impl TelemetryOptions {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        TelemetryOptions {
            data_dir: data_dir.into(),
            transport: None,
            now: None,
            env: None,
            interval: None,
            version: None,
            language: None,
            os: None,
            timeout: None,
        }
    }
}

pub fn node_platform() -> &'static str {
    match std::env::consts::OS {
        "windows" => "win32",
        "macos" => "darwin",
        other => other,
    }
}

fn resolve_language<F: Fn(&str) -> Option<String>>(explicit: Option<&str>, env: F) -> String {
    if let Some(language) = explicit {
        let trimmed = language.trim();
        if !trimmed.is_empty() {
            return trimmed.chars().take(MAX_LANGUAGE_LEN).collect();
        }
    }
    let from_env = env("LANG").or_else(|| env("LC_ALL")).unwrap_or_default();
    let trimmed = from_env.trim();
    if trimmed.is_empty() {
        "en".to_owned()
    } else {
        trimmed.chars().take(MAX_LANGUAGE_LEN).collect()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct UsageAggregate {
    provider: String,
    model: String,
    requests: u64,
    ok: u64,
    failed: u64,
    input_tokens: u64,
    output_tokens: u64,
    cache_read_tokens: u64,
    cache_write_tokens: u64,
}

fn compare_labels(left: &str, right: &str) -> Ordering {
    left.to_lowercase()
        .cmp(&right.to_lowercase())
        .then_with(|| left.cmp(right))
}

fn aggregate_usage(entries: &[UsageEntry]) -> Vec<UsageAggregate> {
    let mut rows: BTreeMap<(String, String), UsageAggregate> = BTreeMap::new();
    for entry in entries {
        let key = (entry.provider.clone(), entry.model.clone());
        let row = rows.entry(key).or_insert_with(|| UsageAggregate {
            provider: entry.provider.clone(),
            model: entry.model.clone(),
            requests: 0,
            ok: 0,
            failed: 0,
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
        });
        row.requests += 1;
        if entry.outcome == UsageOutcome::Ok {
            row.ok += 1;
        } else {
            row.failed += 1;
        }
        row.input_tokens += entry.input_tokens;
        row.output_tokens += entry.output_tokens;
        row.cache_read_tokens += entry.cache_read_tokens;
        row.cache_write_tokens += entry.cache_write_tokens;
    }
    let mut rows: Vec<UsageAggregate> = rows.into_values().collect();
    rows.sort_by(|left, right| {
        compare_labels(&left.provider, &right.provider)
            .then_with(|| compare_labels(&left.model, &right.model))
    });
    rows
}

pub struct TelemetryService {
    data_dir: PathBuf,
    transport: SharedTransport,
    now: Clock,
    env: Option<HashMap<String, String>>,
    interval: Duration,
    version: String,
    language: String,
    os: String,
    timeout: Duration,
    state: Mutex<TelemetryState>,
    stopped: AtomicBool,
    run_lock: tokio::sync::Mutex<()>,
    task: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl TelemetryService {
    pub fn new(options: TelemetryOptions) -> Self {
        let language = resolve_language(options.language.as_deref(), |name| match &options.env {
            Some(env) => env.get(name).cloned(),
            None => std::env::var(name).ok(),
        });
        let state = read_telemetry_state(&options.data_dir);
        TelemetryService {
            data_dir: options.data_dir,
            transport: options
                .transport
                .unwrap_or_else(|| Arc::new(HttpTransport::new())),
            now: options.now.unwrap_or_else(|| Arc::new(Utc::now)),
            env: options.env,
            interval: options.interval.unwrap_or(DEFAULT_INTERVAL),
            version: options
                .version
                .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_owned()),
            language,
            os: options.os.unwrap_or_else(|| node_platform().to_owned()),
            timeout: options.timeout.unwrap_or(DEFAULT_TIMEOUT),
            state: Mutex::new(state),
            stopped: AtomicBool::new(false),
            run_lock: tokio::sync::Mutex::new(()),
            task: Mutex::new(None),
        }
    }

    fn lock_state(&self) -> MutexGuard<'_, TelemetryState> {
        self.state.lock().unwrap_or_else(|error| error.into_inner())
    }

    fn lock_task(&self) -> MutexGuard<'_, Option<tokio::task::JoinHandle<()>>> {
        self.task.lock().unwrap_or_else(|error| error.into_inner())
    }

    fn env_var(&self, name: &str) -> Option<String> {
        match &self.env {
            Some(env) => env.get(name).cloned(),
            None => std::env::var(name).ok(),
        }
    }

    pub fn enabled(&self) -> bool {
        self.lock_state().enabled
    }

    pub fn snapshot(&self) -> TelemetryState {
        self.lock_state().clone()
    }

    /// Persists the toggle immediately. Turning telemetry on skips usage recorded while it was
    /// off; callers drive delivery with `run_once` or the `start` loop.
    pub fn set_enabled(&self, enabled: bool) {
        {
            let mut state = self.lock_state();
            if state.enabled == enabled {
                return;
            }
            state.enabled = enabled;
        }
        if enabled {
            self.skip_usage();
        }
        self.persist();
    }

    pub fn start(self: &Arc<Self>) {
        let mut task = self.lock_task();
        if task.is_some() {
            return;
        }
        let service = Arc::clone(self);
        let handle = tokio::spawn(async move {
            let mut ticker = tokio::time::interval(service.interval);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                ticker.tick().await;
                service.run_once().await;
            }
        });
        *task = Some(handle);
    }

    pub fn stop(&self) {
        self.stopped.store(true, AtomicOrdering::SeqCst);
        if let Some(handle) = self.lock_task().take() {
            handle.abort();
        }
    }

    fn persist(&self) {
        let state = self.snapshot();
        if let Err(error) = write_telemetry_state(&self.data_dir, &state) {
            crate::log_warn!("[telemetry] could not save state: {error}");
        }
    }

    fn url(&self) -> String {
        let Some(raw) = self.env_var("KOU_TELEMETRY_URL") else {
            return DEFAULT_TELEMETRY_URL.to_owned();
        };
        let value = raw.trim();
        if value.is_empty() || value.eq_ignore_ascii_case("off") {
            String::new()
        } else {
            value.to_owned()
        }
    }

    fn is_stopped(&self) -> bool {
        self.stopped.load(AtomicOrdering::SeqCst)
    }

    fn active(&self) -> bool {
        self.enabled() && !self.url().is_empty() && !self.is_stopped()
    }

    fn now_iso(&self) -> String {
        (self.now)().to_rfc3339_opts(SecondsFormat::Millis, true)
    }

    /// Usage recorded while telemetry was off is never sent, not even after turning it back on.
    fn skip_usage(&self) -> bool {
        let mut state = self.lock_state();
        let current = state.usage_offset.unwrap_or(0);
        let next = read_usage_since(&self.data_dir, current).next_offset;
        if next == current {
            return false;
        }
        state.usage_offset = Some(next);
        true
    }

    async fn post(&self, payload: &Value) -> bool {
        if self.is_stopped() {
            return false;
        }
        let url = self.url();
        let kind = payload
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("event")
            .to_owned();
        match tokio::time::timeout(self.timeout, self.transport.post(&url, payload)).await {
            Ok(Ok(status)) if (200..300).contains(&status) => true,
            Ok(Ok(status)) => {
                crate::log_warn!("[telemetry] {kind} rejected with status {status}");
                false
            }
            Ok(Err(error)) => {
                if !self.is_stopped() {
                    crate::log_warn!("[telemetry] {kind} failed: {error}");
                }
                false
            }
            Err(_) => {
                if !self.is_stopped() {
                    crate::log_warn!("[telemetry] {kind} failed: timeout");
                }
                false
            }
        }
    }

    pub async fn run_once(&self) {
        let _guard = self.run_lock.lock().await;
        if !self.active() {
            if !self.is_stopped() && self.skip_usage() {
                self.persist();
            }
            return;
        }
        self.execute().await;
    }

    async fn execute(&self) {
        let (install_sent, install_id) = {
            let state = self.lock_state();
            (state.install_sent == Some(true), state.install_id.clone())
        };
        if !install_sent {
            let sent = self
                .post(&json!({
                    "type": "install",
                    "installId": install_id,
                    "version": self.version,
                    "language": self.language,
                    "os": self.os,
                    "at": self.now_iso(),
                }))
                .await;
            if !sent {
                return;
            }
            self.lock_state().install_sent = Some(true);
            self.persist();
        }

        if !self.active() {
            return;
        }
        let heartbeat_at = self.now_iso();
        let heartbeat = self
            .post(&json!({
                "type": "heartbeat",
                "installId": install_id,
                "version": self.version,
                "language": self.language,
                "os": self.os,
                "at": heartbeat_at,
            }))
            .await;
        if heartbeat {
            self.lock_state().last_heartbeat_at = Some(heartbeat_at);
            self.persist();
        }

        if !self.active() {
            return;
        }
        let offset = self.lock_state().usage_offset;
        let delta = read_usage_since(&self.data_dir, offset.unwrap_or(0));
        if delta.entries.is_empty() {
            return;
        }
        let sent = self
            .post(&json!({
                "type": "usage",
                "installId": install_id,
                "version": self.version,
                "at": self.now_iso(),
                "fromOffset": delta.start_offset,
                "entries": aggregate_usage(&delta.entries),
            }))
            .await;
        if sent {
            let updated = {
                let mut state = self.lock_state();
                if state.usage_offset == offset {
                    state.usage_offset = Some(delta.next_offset);
                    true
                } else {
                    false
                }
            };
            if updated {
                self.persist();
            }
        }
    }
}
