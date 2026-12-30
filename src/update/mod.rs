//! Server self-update: signed release feed, verified downloads, staging and pending state.
mod bridge;
mod extract;
mod feed;
mod hash;
mod install;
mod ordered_json;
mod pending;
mod rollback;
mod server_install;
mod service;
mod signature;
mod transport;

pub use bridge::{DesktopBridge, desktop_host_enabled};
pub use extract::{extract_archive, verify_payload};
pub use feed::{
    UpdateTarget, fetch_manifest, manifest_is_valid, resolve_update_feed_url,
    resolve_update_feed_url_with, select_asset, update_asset_url,
};
pub use hash::{lock_hash, sha256_hex};
pub use install::{
    ExitFn, ServerInstallOptions, ServerLayout, WaitForIdle, apply_failure, detect_server_layout,
    detect_server_layout_with, detect_server_layout_with_env,
};
pub use pending::{PendingAppItem, PendingUpdate, mark_update_healthy, pending_path};
pub use rollback::rollback_pending;
pub use server_install::ServerInstall;
pub use service::{ApplyFn, ApplyReporter, CanApplyFn, NowFn, UpdateService, UpdateServiceOptions};
pub use signature::{
    UPDATE_PUBLIC_KEY, verify_manifest_signature, verify_manifest_signature_bytes,
    verify_manifest_signature_default,
};
pub use transport::{BoxFuture, HttpResponse, ReqwestTransport, TransportError, UpdateTransport};

pub const DEFAULT_UPDATE_FEED_URL: &str =
    "https://updates.kouagent.dev/latest/download/kou-update.json";
pub const PRODUCT_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const MIN_ANDROID_VERSION_CODE: i64 = 1055;
/// Exit code that tells the supervisor to start the server again right away.
pub const RESTART_CODE: i32 = 75;
pub const SERVER_RESTART_CODE: i32 = RESTART_CODE;
pub const DEFAULT_TTL_MS: i64 = 15 * 60 * 1000;
pub const FEED_TIMEOUT_MS: u64 = 10_000;
pub const DOWNLOAD_TIMEOUT_MS: u64 = 30 * 60 * 1000;
pub const DEFAULT_RESTART_DELAY_MS: u64 = 400;
pub const SWAPPED_ITEMS: [&str; 4] = [
    "src",
    "packages/protocol",
    "package.json",
    "package-lock.json",
];

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct UpdateError(pub String);

impl UpdateError {
    pub fn new(message: impl Into<String>) -> Self {
        Self(message.into())
    }
}

pub(crate) fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
