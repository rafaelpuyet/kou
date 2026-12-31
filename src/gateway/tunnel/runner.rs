//! Tunnel runner: waits, provisions, connects and retries until cancelled.
use std::path::PathBuf;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use chrono::Utc;
use tokio_rustls::TlsAcceptor;

use super::api;
use super::bridge::{self, SessionEnd};
use super::channel;
use super::protocol::{self, DEFAULT_API};
use super::storage::Identity;
use crate::gateway::tunnel_state::{TunnelCancel, TunnelReady};
use crate::util::logger;

pub const START_DELAY: Duration = Duration::from_secs(4);
const RETRY_DELAY: Duration = Duration::from_secs(30);

struct AbortTask(tokio::task::JoinHandle<()>);

impl Drop for AbortTask {
    fn drop(&mut self) {
        self.0.abort();
    }
}

pub(crate) fn refresh_delay_for(identity: &Identity) -> Duration {
    let remaining = identity
        .certificate_expiry
        .signed_duration_since(Utc::now());
    if remaining.num_days() < 30 {
        Duration::from_secs(60)
    } else {
        Duration::from_secs(12 * 60 * 60)
    }
}

async fn refresh_loop(
    api_base: String,
    data_dir: PathBuf,
    acceptor: Arc<RwLock<TlsAcceptor>>,
    mut identity: Identity,
    proxy: Option<url::Url>,
) {
    loop {
        tokio::time::sleep(refresh_delay_for(&identity)).await;
        match api::ensure_identity(&api_base, &data_dir, proxy.as_ref()).await {
            Ok(renewed) => {
                if renewed.certificate != identity.certificate {
                    match channel::tls_acceptor(&renewed) {
                        Ok(next) => {
                            if let Ok(mut guard) = acceptor.write() {
                                *guard = next;
                            }
                            logger::info("[push] OpenTunnel certificate renewed");
                        }
                        Err(error) => logger::warn(format!(
                            "[push] OpenTunnel renewed certificate rejected: {error}"
                        )),
                    }
                }
                identity = renewed;
            }
            Err(error) => logger::debug(format!(
                "[push] OpenTunnel certificate refresh failed: {error}"
            )),
        }
    }
}

/// Options for one tunnel installation: data directory, local target port and API base.
#[derive(Clone)]
pub struct TunnelOptions {
    data_dir: PathBuf,
    api_base: Option<String>,
    on_ready: Option<TunnelReady>,
    routes: super::routes::Routes,
    proxy: Option<String>,
}

impl TunnelOptions {
    pub fn new(data_dir: impl Into<PathBuf>, port: u16) -> Self {
        TunnelOptions {
            data_dir: data_dir.into(),
            api_base: None,
            on_ready: None,
            routes: super::routes::root_routes(port),
            proxy: None,
        }
    }

    pub fn api_base(mut self, api_base: impl Into<String>) -> Self {
        self.api_base = Some(api_base.into());
        self
    }

    pub fn on_ready(mut self, on_ready: TunnelReady) -> Self {
        self.on_ready = Some(on_ready);
        self
    }

    /// Adds or replaces a route using the SDK's route name, target and PROXY protocol rules.
    pub fn route(
        mut self,
        name: &str,
        target: &str,
        proxy_protocol: Option<&str>,
    ) -> Result<Self, String> {
        let route = super::routes::resolve_route(name, target, proxy_protocol)?;
        self.routes.insert(name.to_owned(), route);
        Ok(self)
    }

    pub fn proxy(mut self, proxy: impl Into<String>) -> Self {
        self.proxy = Some(proxy.into());
        self
    }

    fn resolved_api_base(&self) -> String {
        self.api_base
            .clone()
            .or_else(|| {
                std::env::var("OPENTUNNEL_API")
                    .ok()
                    .map(|value| value.trim().to_owned())
                    .filter(|value| !value.is_empty())
            })
            .unwrap_or_else(|| DEFAULT_API.to_owned())
    }
}

async fn connect_forever(
    options: &TunnelOptions,
    api_base: &str,
    identity: &Identity,
    acceptor: Arc<RwLock<TlsAcceptor>>,
    proxy: Option<url::Url>,
) -> Result<(), String> {
    let mut attempt = 0u32;
    loop {
        match bridge::run_session(
            api_base,
            &options.routes,
            identity,
            acceptor.clone(),
            proxy.as_ref(),
        )
        .await
        {
            SessionEnd::Fatal(error) => return Err(error),
            SessionEnd::Retry { error, attached } => {
                if attached {
                    attempt = 0;
                }
                let delay = protocol::reconnect_delay(attempt);
                attempt = attempt.saturating_add(1);
                logger::debug(format!(
                    "[push] OpenTunnel bridge retry in {} ms: {error}",
                    delay.as_millis()
                ));
                tokio::time::sleep(delay).await;
            }
        }
    }
}

/// Provisions the identity, reports the public URL and serves the bridge until a fatal error.
pub async fn run_once(options: &TunnelOptions) -> Result<(), String> {
    let api_base = options.resolved_api_base();
    let proxy = match options.proxy.as_deref() {
        Some(value) => Some(super::proxy::parse_proxy(value, "The proxy option")?),
        None => None,
    };
    let identity = api::ensure_identity(&api_base, &options.data_dir, proxy.as_ref()).await?;
    let acceptor = Arc::new(RwLock::new(channel::tls_acceptor(&identity)?));
    let refresh = tokio::spawn(refresh_loop(
        api_base.clone(),
        options.data_dir.clone(),
        acceptor.clone(),
        identity.clone(),
        proxy.clone(),
    ));
    let _refresh = AbortTask(refresh);
    if let Some(on_ready) = &options.on_ready {
        on_ready(format!("https://{}", identity.hostname));
    }
    connect_forever(options, &api_base, &identity, acceptor, proxy).await
}

pub(crate) async fn run_default(
    data_dir: PathBuf,
    port: u16,
    cancel: TunnelCancel,
    ready: TunnelReady,
) {
    let options = TunnelOptions::new(data_dir, port).on_ready(ready);
    let cancelled = tokio::select! {
        _ = cancel.cancelled() => true,
        _ = tokio::time::sleep(START_DELAY) => cancel.is_cancelled(),
    };
    if cancelled {
        return;
    }
    while !cancel.is_cancelled() {
        let result = tokio::select! {
            _ = cancel.cancelled() => break,
            result = run_once(&options) => result,
        };
        if cancel.is_cancelled() {
            break;
        }
        if let Err(error) = result {
            logger::warn("[push] OpenTunnel is unavailable. Retrying in 30 seconds.");
            logger::debug(format!("[push] OpenTunnel: {error}"));
        }
        tokio::select! {
            _ = cancel.cancelled() => break,
            _ = tokio::time::sleep(RETRY_DELAY) => {}
        }
    }
}
