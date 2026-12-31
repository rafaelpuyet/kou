//! Per-profile outage tracking, hourly probes and persisted routine retries.
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use futures_util::future::BoxFuture;
use kou_protocol::TurnErrorCode;
use rusqlite::{OptionalExtension, params};

use crate::util::cancel::{TurnCancelKind, TurnCancellation};

pub const HOUR_MS: i64 = 3_600_000;
pub const RETRY_DELAY_MS: i64 = 300_000;

pub type ProbeFn = Arc<dyn Fn(String) -> BoxFuture<'static, bool> + Send + Sync>;
pub type NowFn = Arc<dyn Fn() -> i64 + Send + Sync>;
pub type SleepFn = Arc<dyn Fn(i64) -> BoxFuture<'static, ()> + Send + Sync>;
pub type NotifyFn =
    Arc<dyn Fn(String, String, Option<TurnErrorCode>) -> BoxFuture<'static, bool> + Send + Sync>;
pub type RecoveredFn = Arc<dyn Fn(String) + Send + Sync>;
pub type RoutineErrorFn = Arc<dyn Fn(String, String, u32, String, TurnErrorCode) + Send + Sync>;

/// A provider failure is anything the turn classifier does not leave as `unknown`.
pub fn is_provider_failure(message: &str) -> bool {
    let info = crate::gateway::push::turn_error::classify_turn_error_text(message);
    info.code != TurnErrorCode::Unknown
        || message.contains("statusCode")
        || message.contains("APICallError")
        || message.contains("RetryError")
}

pub struct ProfileHealth {
    pub(super) data_dir: PathBuf,
    probe: ProbeFn,
    now: NowFn,
    pub(super) sleep: SleepFn,
    pub(super) shutdown: TurnCancellation,
    probing: Mutex<std::collections::BTreeSet<String>>,
    revisions: Mutex<std::collections::BTreeMap<String, u64>>,
    active: Mutex<std::collections::BTreeMap<String, u32>>,
    sending: Mutex<std::collections::BTreeSet<String>>,
    notify: Mutex<Option<NotifyFn>>,
    recovered: Mutex<Option<RecoveredFn>>,
    pub(super) routine_error: Mutex<Option<RoutineErrorFn>>,
}

impl std::fmt::Debug for ProfileHealth {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("ProfileHealth")
            .field("data_dir", &self.data_dir)
            .finish()
    }
}

impl ProfileHealth {
    pub fn new(data_dir: impl Into<PathBuf>, probe: ProbeFn) -> Self {
        let sleep: SleepFn = Arc::new(|ms| {
            Box::pin(async move {
                if ms > 0 {
                    tokio::time::sleep(std::time::Duration::from_millis(ms as u64)).await;
                }
            })
        });
        Self::with_clock(
            data_dir,
            probe,
            Arc::new(|| chrono::Utc::now().timestamp_millis()),
            sleep,
        )
    }

    pub fn with_clock(
        data_dir: impl Into<PathBuf>,
        probe: ProbeFn,
        now: NowFn,
        sleep: SleepFn,
    ) -> Self {
        ProfileHealth {
            data_dir: data_dir.into(),
            probe,
            now,
            sleep,
            shutdown: TurnCancellation::new(),
            probing: Mutex::new(Default::default()),
            revisions: Mutex::new(Default::default()),
            active: Mutex::new(Default::default()),
            sending: Mutex::new(Default::default()),
            notify: Mutex::new(None),
            recovered: Mutex::new(None),
            routine_error: Mutex::new(None),
        }
    }

    pub fn set_notify(&self, notify: NotifyFn) {
        if let Ok(mut slot) = self.notify.lock() {
            *slot = Some(notify);
        }
    }

    pub fn set_recovered(&self, recovered: RecoveredFn) {
        if let Ok(mut slot) = self.recovered.lock() {
            *slot = Some(recovered);
        }
    }

    pub fn set_routine_error(&self, handler: RoutineErrorFn) {
        if let Ok(mut slot) = self.routine_error.lock() {
            *slot = Some(handler);
        }
    }

    pub fn now(&self) -> i64 {
        (self.now)()
    }

    pub fn is_down(&self, profile: &str) -> bool {
        crate::storage::with_db(&self.data_dir, |db| {
            let found = db
                .query_row(
                    "SELECT 1 FROM model_outages WHERE profile=?",
                    params![profile],
                    |_| Ok(()),
                )
                .optional()?
                .is_some();
            Ok(found)
        })
        .unwrap_or(false)
    }

    pub fn forget(&self, profile: &str) -> bool {
        crate::storage::with_db(&self.data_dir, |db| {
            let changed = db.execute(
                "DELETE FROM model_outages WHERE profile=?",
                params![profile],
            )?;
            Ok(changed == 1)
        })
        .unwrap_or(false)
    }

    fn restore(&self, profile: &str) {
        if self.forget(profile)
            && let Ok(slot) = self.recovered.lock()
            && let Some(handler) = slot.as_ref()
        {
            handler(profile.to_owned());
        }
    }

    /// The profile points at other models: previous outages no longer describe it.
    pub fn reconfigured(&self, profile: &str) {
        if let Ok(mut revisions) = self.revisions.lock() {
            *revisions.entry(profile.to_owned()).or_insert(0) += 1;
        }
        self.clear_probing(profile);
        self.restore(profile);
    }

    fn clear_probing(&self, profile: &str) {
        if let Ok(mut probing) = self.probing.lock() {
            probing.remove(profile);
        }
    }

    fn is_probing(&self, profile: &str) -> bool {
        self.probing
            .lock()
            .map(|set| set.contains(profile))
            .unwrap_or(false)
    }

    fn chat_for(&self, session: &str) -> String {
        let store = crate::storage::open_db(&self.data_dir)
            .ok()
            .map(crate::session::SessionStore::open);
        let exists = store
            .as_ref()
            .is_some_and(|store| store.session_exists(session).unwrap_or(false));
        if exists {
            return session.to_owned();
        }
        store
            .and_then(|store| store.default_session_id().ok())
            .unwrap_or_else(|| crate::session::LEGACY_SESSION_ID.to_owned())
    }

    async fn flush(&self, profile: &str, session: &str, reason: Option<TurnErrorCode>) {
        let handler = self.notify.lock().ok().and_then(|slot| slot.clone());
        let Some(handler) = handler else {
            return;
        };
        {
            let Ok(mut sending) = self.sending.lock() else {
                return;
            };
            if !sending.insert(profile.to_owned()) {
                return;
            }
        }
        let chat = self.chat_for(session);
        let delivered = handler(profile.to_owned(), chat, reason).await;
        if delivered {
            let _ = crate::storage::with_db(&self.data_dir, |db| {
                db.execute(
                    "UPDATE model_outages SET notice=NULL WHERE profile=? AND notice=?",
                    params![profile, session],
                )?;
                Ok(())
            });
        }
        if let Ok(mut sending) = self.sending.lock() {
            sending.remove(profile);
        }
    }

    pub async fn run<T, E, F>(&self, profile: &str, execute: F, session: &str) -> Result<T, E>
    where
        F: std::future::Future<Output = Result<T, E>>,
        E: std::fmt::Display,
    {
        self.track_active(profile, 1);
        let revision = self.revision_of(profile);
        let result = execute.await;
        match result {
            Ok(value) => {
                self.restore(profile);
                self.track_active(profile, -1);
                Ok(value)
            }
            Err(error) => {
                let message = error.to_string();
                if is_provider_failure(&message) {
                    self.clear_probing(profile);
                    if revision == self.revision_of(profile) {
                        let notice = self.record_outage(profile, session);
                        if let Some(session) = notice {
                            let reason =
                                crate::gateway::push::turn_error::classify_turn_error_text(
                                    &message,
                                )
                                .code;
                            self.flush(profile, &session, Some(reason)).await;
                        }
                    }
                }
                self.track_active(profile, -1);
                Err(error)
            }
        }
    }

    fn revision_of(&self, profile: &str) -> u64 {
        self.revisions
            .lock()
            .ok()
            .and_then(|map| map.get(profile).copied())
            .unwrap_or(0)
    }

    fn track_active(&self, profile: &str, delta: i32) {
        if let Ok(mut active) = self.active.lock() {
            let count = active.entry(profile.to_owned()).or_insert(0);
            if delta > 0 {
                *count += 1;
            } else if *count <= 1 {
                active.remove(profile);
            } else {
                *count -= 1;
            }
        }
    }

    fn record_outage(&self, profile: &str, session: &str) -> Option<String> {
        let probe_at = self.now() + HOUR_MS;
        let result = crate::storage::with_db(&self.data_dir, |db| {
            let notice: Option<Option<String>> = db
                .query_row(
                    "INSERT INTO model_outages(profile, probe_at, notice) VALUES(?, ?, ?) \
                     ON CONFLICT(profile) DO UPDATE SET probe_at=excluded.probe_at RETURNING notice",
                    params![profile, probe_at, session],
                    |row| row.get(0),
                )
                .optional()?;
            Ok(notice.flatten())
        });
        result.ok().flatten()
    }

    /// Flushes pending outage notices and probes damaged profiles whose hour elapsed.
    pub async fn tick(&self) {
        let now = self.now();
        let pending = crate::storage::with_db(&self.data_dir, |db| {
            let mut statement = db.prepare(
                "SELECT profile, notice, probe_at FROM model_outages \
                 WHERE notice IS NOT NULL OR probe_at <= ?",
            )?;
            let rows = statement
                .query_map(params![now], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, i64>(2)?,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .unwrap_or_default();
        for (profile, notice, probe_at) in pending {
            if let Some(session) = notice {
                self.flush(&profile, &session, None).await;
            }
            if probe_at > self.now() || self.is_active(&profile) || self.is_probing(&profile) {
                continue;
            }
            let claimed = crate::storage::with_db(&self.data_dir, |db| {
                let changed = db.execute(
                    "UPDATE model_outages SET probe_at=? WHERE profile=? AND probe_at=?",
                    params![self.now() + HOUR_MS, profile, probe_at],
                )?;
                Ok(changed > 0)
            })
            .unwrap_or(false);
            if !claimed {
                continue;
            }
            if let Ok(mut probing) = self.probing.lock() {
                probing.insert(profile.clone());
            }
            let ok = (self.probe)(profile.clone()).await;
            let still_current = self.is_probing(&profile) && !self.is_stopped();
            if ok && still_current {
                self.restore(&profile);
            }
            self.clear_probing(&profile);
        }
    }

    fn is_active(&self, profile: &str) -> bool {
        self.active
            .lock()
            .map(|map| map.get(profile).copied().unwrap_or(0) > 0)
            .unwrap_or(false)
    }

    /// Checks outages every minute until the server stops.
    pub fn start(self: &Arc<Self>) {
        let health = self.clone();
        tokio::spawn(async move {
            while !health.is_stopped() {
                health.tick().await;
                tokio::select! {
                    () = health.shutdown.cancelled() => return,
                    () = tokio::time::sleep(std::time::Duration::from_secs(60)) => {}
                }
            }
        });
    }

    pub fn stop(&self) {
        self.shutdown
            .cancel_with_kind(TurnCancelKind::Shutdown, "shutdown");
    }

    pub fn is_stopped(&self) -> bool {
        self.shutdown.is_cancelled()
    }
}
