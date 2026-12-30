use std::sync::{Arc, Mutex};

use chrono::{SecondsFormat, Utc};
use kou_protocol::{UpdateManifest, UpdateState, UpdateStatus, compare_versions};

use super::bridge::DesktopBridge;
use super::feed::{fetch_manifest, resolve_update_feed_url};
use super::transport::{BoxFuture, ReqwestTransport, UpdateTransport};
use super::{DEFAULT_TTL_MS, PRODUCT_VERSION, UpdateError, now_ms};

pub type ApplyReporter = Arc<dyn Fn(String) + Send + Sync>;
pub type ApplyFn = Arc<
    dyn Fn(UpdateManifest, ApplyReporter) -> BoxFuture<'static, Result<(), UpdateError>>
        + Send
        + Sync,
>;
pub type CanApplyFn = Arc<dyn Fn(&UpdateManifest) -> bool + Send + Sync>;
pub type NowFn = Arc<dyn Fn() -> i64 + Send + Sync>;

#[derive(Default)]
pub struct UpdateServiceOptions {
    pub current: Option<String>,
    pub feed_url: Option<String>,
    /// Base64 raw Ed25519 public key; defaults to the embedded release key.
    pub update_public_key: Option<String>,
    pub transport: Option<Arc<dyn UpdateTransport>>,
    pub now_ms: Option<NowFn>,
    pub ttl_ms: Option<i64>,
    /// Applies the update; absent when this installation cannot update itself.
    pub apply: Option<ApplyFn>,
    /// Extra applicability check (dependencies, runtime); defaults to true.
    pub can_apply: Option<CanApplyFn>,
    /// Desktop host relay; when present status and apply go through its bridge files.
    pub bridge: Option<Arc<DesktopBridge>>,
}

#[derive(Default)]
struct ServiceState {
    manifest: Option<UpdateManifest>,
    checked_at: i64,
    error: Option<String>,
    state: Option<UpdateState>,
}

impl ServiceState {
    fn state(&self) -> UpdateState {
        self.state.unwrap_or(UpdateState::Idle)
    }
}

pub struct UpdateService {
    current: String,
    feed_url: String,
    update_public_key: Option<String>,
    transport: Arc<dyn UpdateTransport>,
    now_ms: NowFn,
    ttl_ms: i64,
    apply_update: Option<ApplyFn>,
    can_apply: Option<CanApplyFn>,
    bridge: Option<Arc<DesktopBridge>>,
    shared: Arc<Mutex<ServiceState>>,
}

impl UpdateService {
    pub fn new(options: UpdateServiceOptions) -> Self {
        Self {
            current: options
                .current
                .unwrap_or_else(|| PRODUCT_VERSION.to_owned()),
            feed_url: resolve_update_feed_url(options.feed_url.as_deref()),
            update_public_key: options.update_public_key,
            transport: options
                .transport
                .unwrap_or_else(|| Arc::new(ReqwestTransport::new())),
            now_ms: options.now_ms.unwrap_or_else(|| Arc::new(now_ms)),
            ttl_ms: options.ttl_ms.unwrap_or(DEFAULT_TTL_MS),
            apply_update: options.apply,
            can_apply: options.can_apply,
            bridge: options.bridge,
            shared: Arc::new(Mutex::new(ServiceState::default())),
        }
    }

    pub async fn status(&self, force: bool) -> UpdateStatus {
        if let Some(bridge) = &self.bridge {
            return bridge.status();
        }
        if self.needs_refresh(force) {
            self.refresh().await;
        }
        self.snapshot()
    }

    pub async fn apply(&self) -> Result<UpdateStatus, UpdateError> {
        if let Some(bridge) = &self.bridge {
            return bridge.apply();
        }
        if self.current_state() == UpdateState::Applying {
            return Ok(self.snapshot());
        }
        if self.needs_refresh(false) {
            self.refresh().await;
        }
        let manifest = self.shared.lock().unwrap().manifest.clone();
        let Some(manifest) = manifest else {
            return Err(UpdateError::new("No update is available."));
        };
        if compare_versions(&manifest.version, &self.current) <= 0 {
            return Err(UpdateError::new("No update is available."));
        }
        let Some(apply_update) = self.apply_update.clone() else {
            return Err(UpdateError::new("This instance cannot update itself."));
        };
        if let Some(can_apply) = &self.can_apply
            && !can_apply(&manifest)
        {
            return Err(UpdateError::new(
                "This update cannot be applied automatically on this instance.",
            ));
        }
        {
            let mut state = self.shared.lock().unwrap();
            state.state = Some(UpdateState::Applying);
            state.error = None;
        }
        let reporter: ApplyReporter = {
            let shared = self.shared.clone();
            Arc::new(move |message| {
                let mut state = shared.lock().unwrap();
                state.state = Some(UpdateState::Failed);
                state.error = Some(message);
            })
        };
        if let Err(error) = apply_update(manifest, reporter).await {
            let mut state = self.shared.lock().unwrap();
            state.state = Some(UpdateState::Failed);
            state.error = Some(error.to_string());
            return Err(error);
        }
        Ok(self.snapshot())
    }

    fn current_state(&self) -> UpdateState {
        self.shared.lock().unwrap().state()
    }

    fn needs_refresh(&self, force: bool) -> bool {
        if force {
            return true;
        }
        let state = self.shared.lock().unwrap();
        state.manifest.is_none() || (self.now_ms)() - state.checked_at >= self.ttl_ms
    }

    async fn refresh(&self) {
        let fetched = fetch_manifest(
            self.transport.as_ref(),
            &self.feed_url,
            self.update_public_key.as_deref(),
        )
        .await;
        let mut state = self.shared.lock().unwrap();
        match fetched {
            Ok(manifest) => {
                state.manifest = Some(manifest);
                state.error = None;
            }
            Err(error) => {
                state.manifest = None;
                state.error = Some(error.0);
            }
        }
        state.checked_at = (self.now_ms)();
    }

    fn snapshot(&self) -> UpdateStatus {
        let state = self.shared.lock().unwrap();
        let latest = state
            .manifest
            .as_ref()
            .map(|manifest| manifest.version.clone());
        let available = latest
            .as_deref()
            .is_some_and(|version| compare_versions(version, &self.current) > 0);
        let applicable = self.apply_update.is_some()
            && state.manifest.as_ref().is_some_and(|manifest| {
                self.can_apply.as_ref().is_none_or(|check| check(manifest))
            });
        let notes = state
            .manifest
            .as_ref()
            .and_then(|manifest| manifest.notes.clone())
            .filter(|notes| !notes.is_empty());
        let checked_at = (state.checked_at > 0)
            .then(|| chrono::DateTime::<Utc>::from_timestamp_millis(state.checked_at))
            .flatten()
            .map(|time| time.to_rfc3339_opts(SecondsFormat::Millis, true));
        UpdateStatus {
            current: self.current.clone(),
            latest,
            available,
            notes,
            can_update: applicable && available,
            state: state.state(),
            busy: None,
            error: state.error.clone(),
            checked_at,
        }
    }
}
