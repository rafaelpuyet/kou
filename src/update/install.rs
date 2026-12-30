use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use kou_protocol::{UpdateManifest, compare_versions};

use super::feed::resolve_update_feed_url;
use super::hash::lock_hash;
use super::transport::{BoxFuture, UpdateTransport};
use super::{DEFAULT_RESTART_DELAY_MS, DOWNLOAD_TIMEOUT_MS, UpdateError};

pub type ExtractFn = Arc<dyn Fn(&Path, &Path) -> Result<(), UpdateError> + Send + Sync>;
pub type ExitFn = Arc<dyn Fn(i32) + Send + Sync>;
pub type WaitForIdle = Arc<dyn Fn() -> BoxFuture<'static, ()> + Send + Sync>;
pub type NowMsFn = Arc<dyn Fn() -> i64 + Send + Sync>;

/// Where the server updates itself: a mounted code volume or the supervised app folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServerLayout {
    CodeVolume {
        code_dir: PathBuf,
        base_dir: PathBuf,
        lock_hash: Option<String>,
    },
    AppDir {
        app_root: PathBuf,
        base_dir: PathBuf,
        lock_hash: Option<String>,
    },
}

impl ServerLayout {
    pub fn kind(&self) -> &'static str {
        match self {
            Self::CodeVolume { .. } => "code-volume",
            Self::AppDir { .. } => "app-dir",
        }
    }

    pub fn base_dir(&self) -> &Path {
        match self {
            Self::CodeVolume { base_dir, .. } | Self::AppDir { base_dir, .. } => base_dir,
        }
    }

    pub fn lock_hash(&self) -> Option<&str> {
        match self {
            Self::CodeVolume { lock_hash, .. } | Self::AppDir { lock_hash, .. } => {
                lock_hash.as_deref()
            }
        }
    }
}

pub struct ServerInstallOptions {
    pub data_dir: PathBuf,
    pub feed_url: Option<String>,
    pub base_dir: Option<PathBuf>,
    pub env: Option<BTreeMap<String, String>>,
    pub transport: Option<Arc<dyn UpdateTransport>>,
    pub extract: Option<ExtractFn>,
    pub exit: Option<ExitFn>,
    pub restart_delay_ms: Option<u64>,
    pub wait_for_idle: Option<WaitForIdle>,
    pub now_ms: Option<NowMsFn>,
    /// Runtime floor checked against `server.node` when configured.
    pub node_version: Option<String>,
    pub download_timeout_ms: Option<u64>,
}

impl ServerInstallOptions {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            data_dir: data_dir.into(),
            feed_url: None,
            base_dir: None,
            env: None,
            transport: None,
            extract: None,
            exit: None,
            restart_delay_ms: None,
            wait_for_idle: None,
            now_ms: None,
            node_version: None,
            download_timeout_ms: None,
        }
    }
}

pub(crate) struct ResolvedInstallOptions {
    pub data_dir: PathBuf,
    pub layout: Option<ServerLayout>,
    pub feed_url: String,
    pub transport: Arc<dyn UpdateTransport>,
    pub extract: ExtractFn,
    pub exit: ExitFn,
    pub restart_delay_ms: u64,
    pub wait_for_idle: WaitForIdle,
    pub now_ms: NowMsFn,
    pub node_version: Option<String>,
    pub download_timeout_ms: u64,
}

impl ResolvedInstallOptions {
    pub fn resolve(options: ServerInstallOptions) -> Self {
        let base_dir = options
            .base_dir
            .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
        let layout = match &options.env {
            Some(env) => detect_server_layout_with_env(&base_dir, env),
            None => detect_server_layout(&base_dir),
        };
        Self {
            data_dir: options.data_dir,
            layout,
            feed_url: resolve_update_feed_url(options.feed_url.as_deref()),
            transport: options
                .transport
                .unwrap_or_else(|| Arc::new(super::ReqwestTransport::new())),
            extract: options
                .extract
                .unwrap_or_else(|| Arc::new(super::extract::extract_archive)),
            exit: options.exit.unwrap_or_else(|| {
                Arc::new(|code: i32| {
                    std::process::exit(code);
                })
            }),
            restart_delay_ms: options.restart_delay_ms.unwrap_or(DEFAULT_RESTART_DELAY_MS),
            wait_for_idle: options
                .wait_for_idle
                .unwrap_or_else(|| Arc::new(|| Box::pin(async {}))),
            now_ms: options.now_ms.unwrap_or_else(|| Arc::new(super::now_ms)),
            node_version: options.node_version,
            download_timeout_ms: options.download_timeout_ms.unwrap_or(DOWNLOAD_TIMEOUT_MS),
        }
    }
}

fn absolute(path: &Path) -> PathBuf {
    std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf())
}

fn is_writable_dir(path: &Path) -> bool {
    fs::metadata(path)
        .map(|metadata| metadata.is_dir() && !metadata.permissions().readonly())
        .unwrap_or(false)
}

fn hash_file_or_none(path: &Path) -> Option<String> {
    fs::read_to_string(path)
        .ok()
        .map(|content| lock_hash(&content))
}

pub fn detect_server_layout(base_dir: &Path) -> Option<ServerLayout> {
    detect_server_layout_with(base_dir, |key| std::env::var(key).ok())
}

pub fn detect_server_layout_with_env(
    base_dir: &Path,
    env: &BTreeMap<String, String>,
) -> Option<ServerLayout> {
    detect_server_layout_with(base_dir, |key| env.get(key).cloned())
}

pub fn detect_server_layout_with(
    base_dir: &Path,
    env: impl Fn(&str) -> Option<String>,
) -> Option<ServerLayout> {
    let base = absolute(base_dir);
    let code_dir_raw = env("KOU_CODE_DIR").unwrap_or_default().trim().to_owned();
    if !code_dir_raw.is_empty() {
        let code_dir = absolute(Path::new(&code_dir_raw));
        if code_dir != base && is_writable_dir(&code_dir) {
            return Some(ServerLayout::CodeVolume {
                lock_hash: hash_file_or_none(&base.join("package-lock.json")),
                code_dir,
                base_dir: base,
            });
        }
    }
    // Bare metal and single-folder Docker only update when started through the supervisor.
    if env("KOU_SERVER_UPDATE").as_deref() != Some("1") {
        return None;
    }
    if !is_writable_dir(&base) {
        return None;
    }
    if !base.join("src").join("index.ts").is_file() {
        return None;
    }
    if !base
        .join("packages")
        .join("protocol")
        .join("package.json")
        .is_file()
    {
        return None;
    }
    let lock_hash = hash_file_or_none(&base.join("package-lock.json"));
    Some(ServerLayout::AppDir {
        app_root: base.clone(),
        base_dir: base,
        lock_hash,
    })
}

/// Reason an update cannot be applied on this instance, or `None` when it can.
pub fn apply_failure(
    layout: &Option<ServerLayout>,
    manifest: &UpdateManifest,
    node_version: Option<&str>,
) -> Option<String> {
    let Some(layout) = layout else {
        return Some("This instance cannot update itself.".to_owned());
    };
    let Some(asset) = manifest.server.as_ref() else {
        return Some("This update has no server package.".to_owned());
    };
    if let Some(deps_hash) = &asset.deps_hash {
        let matches = layout
            .lock_hash()
            .is_some_and(|local| local.eq_ignore_ascii_case(deps_hash));
        if !matches {
            return Some(
                if layout.kind() == "code-volume" {
                    "This update needs a new Docker image."
                } else {
                    "This update needs new dependencies installed."
                }
                .to_owned(),
            );
        }
    }
    if let (Some(node), Some(running)) = (&asset.node, node_version)
        && compare_versions(running, node) < 0
    {
        return Some(format!("This update needs Node.js {node} or newer."));
    }
    None
}
