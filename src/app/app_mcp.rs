//! MCP connection loader: coalesces reload requests so a change during loading runs once more.
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use futures_util::future::BoxFuture;
use tokio::sync::Mutex;

pub type ConnectAllFn = Arc<dyn Fn() -> BoxFuture<'static, Result<(), String>> + Send + Sync>;
pub type StopFn = Arc<dyn Fn() + Send + Sync>;

struct WiringState {
    connect_all: ConnectAllFn,
    stop: StopFn,
    requested: AtomicBool,
    gate: Mutex<()>,
}

#[derive(Clone)]
pub struct McpWiring {
    state: Arc<WiringState>,
}

impl McpWiring {
    pub fn new(connect_all: ConnectAllFn, stop: StopFn) -> Self {
        McpWiring {
            state: Arc::new(WiringState {
                connect_all,
                stop,
                requested: AtomicBool::new(false),
                gate: Mutex::new(()),
            }),
        }
    }

    /// Connects configured servers; a change requested while loading triggers another pass.
    pub fn load_mcp(&self) -> BoxFuture<'static, Result<(), String>> {
        let state = self.state.clone();
        Box::pin(async move {
            state.requested.store(true, Ordering::SeqCst);
            let _guard = state.gate.lock().await;
            loop {
                if !state.requested.swap(false, Ordering::SeqCst) {
                    return Ok(());
                }
                if let Err(error) = (state.connect_all)().await
                    && !state.requested.load(Ordering::SeqCst)
                {
                    return Err(error);
                }
            }
        })
    }

    pub fn is_reloading(&self) -> bool {
        self.state.gate.try_lock().is_err()
    }

    pub fn stop(&self) {
        (self.state.stop)();
    }
}

/// Watches `mcp.reload` for modification and reloads the given wiring.
pub struct McpReloadWatch {
    wiring: McpWiring,
}

impl McpReloadWatch {
    pub fn new(wiring: McpWiring) -> Self {
        McpReloadWatch { wiring }
    }

    pub fn start(&self, data_dir: std::path::PathBuf) -> Arc<dyn Fn() + Send + Sync> {
        let wiring = self.wiring.clone();
        let reload_file = data_dir.join("mcp.reload");
        let stamp = std::fs::metadata(&reload_file)
            .and_then(|meta| meta.modified())
            .ok();
        let stopped = Arc::new(AtomicBool::new(false));
        let stop_flag = stopped.clone();
        tokio::spawn(async move {
            let mut last = stamp;
            let mut ticker = tokio::time::interval(std::time::Duration::from_secs(1));
            loop {
                ticker.tick().await;
                if stop_flag.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(meta) = std::fs::metadata(&reload_file) else {
                    continue;
                };
                let Ok(modified) = meta.modified() else {
                    continue;
                };
                if last == Some(modified) || wiring.is_reloading() {
                    continue;
                }
                last = Some(modified);
                let _ = wiring.load_mcp().await;
            }
        });
        Arc::new(move || stopped.store(true, Ordering::SeqCst))
    }
}
