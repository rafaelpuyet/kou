//! Ordered, idempotent app shutdown: stop admitting work, drain, close resources, release lock.
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock};

use futures_util::future::BoxFuture;
use tokio::sync::{Notify, watch};

pub type SyncHook = Arc<dyn Fn() + Send + Sync>;
pub type AsyncHook = Arc<dyn Fn() -> BoxFuture<'static, ()> + Send + Sync>;

pub struct RoutineStop {
    pub stop: SyncHook,
    pub drain: AsyncHook,
}

pub struct SubagentStop {
    pub abort: SyncHook,
    pub drain: AsyncHook,
}

pub struct GatewayStop {
    pub close: SyncHook,
    pub abort_in_progress: SyncHook,
    pub drain: AsyncHook,
}

pub struct ToolsStop {
    pub processes: AsyncHook,
    pub browser: AsyncHook,
    pub mcp: AsyncHook,
}

pub struct StopDeps {
    pub telemetry_stop: SyncHook,
    pub health_stop: Option<SyncHook>,
    pub routine: Option<RoutineStop>,
    pub mcp_stop: Option<SyncHook>,
    pub subagents: Option<SubagentStop>,
    pub gateway: Option<GatewayStop>,
    pub channels: Vec<AsyncHook>,
    pub curator_stop: Option<SyncHook>,
    pub tools: Option<ToolsStop>,
    pub review_queue_drain: Option<AsyncHook>,
    pub release_instance_lock: SyncHook,
}

impl StopDeps {
    pub fn new(release_instance_lock: SyncHook) -> Self {
        StopDeps {
            telemetry_stop: Arc::new(|| {}),
            health_stop: None,
            routine: None,
            mcp_stop: None,
            subagents: None,
            gateway: None,
            channels: Vec::new(),
            curator_stop: None,
            tools: None,
            review_queue_drain: None,
            release_instance_lock,
        }
    }
}

struct Inner {
    deps: StopDeps,
    started: AtomicBool,
    finished: AtomicBool,
    done: Notify,
}

/// Creates the idempotent shutdown handler: concurrent and repeated calls share one stop.
pub fn create_stop_handler(deps: StopDeps) -> Arc<StopHandler> {
    Arc::new(StopHandler {
        inner: Arc::new(Inner {
            deps,
            started: AtomicBool::new(false),
            finished: AtomicBool::new(false),
            done: Notify::new(),
        }),
    })
}

pub struct StopHandler {
    inner: Arc<Inner>,
}

type StopFuture = Pin<Box<dyn Future<Output = ()> + Send>>;

async fn settled(hook: &AsyncHook) {
    let _ = std::panic::AssertUnwindSafe(hook()).catch_unwind().await;
}

use futures_util::FutureExt;

impl StopHandler {
    pub fn stop(&self) -> StopFuture {
        let inner = self.inner.clone();
        Box::pin(async move {
            if inner.started.swap(true, Ordering::SeqCst) {
                while !inner.finished.load(Ordering::SeqCst) {
                    inner.done.notified().await;
                }
                return;
            }
            let deps = &inner.deps;
            (deps.telemetry_stop)();
            if let Some(stop) = &deps.health_stop {
                stop();
            }
            if let Some(routine) = &deps.routine {
                (routine.stop)();
            }
            if let Some(stop) = &deps.mcp_stop {
                stop();
            }
            if let Some(subagents) = &deps.subagents {
                (subagents.abort)();
            }
            if let Some(gateway) = &deps.gateway {
                (gateway.close)();
            }
            // Channels stop before aborting turns so pending approvals can still be retained.
            let channels = {
                let mut futures = Vec::new();
                for channel in &deps.channels {
                    futures.push(settled(channel));
                }
                futures
            };
            let closing = futures_util::future::join_all(channels);
            if let Some(gateway) = &deps.gateway {
                (gateway.abort_in_progress)();
            }
            if let Some(stop) = &deps.curator_stop {
                stop();
            }
            let routine_drain = async {
                if let Some(routine) = &deps.routine {
                    settled(&routine.drain).await;
                }
            };
            let gateway_drain = async {
                if let Some(gateway) = &deps.gateway {
                    settled(&gateway.drain).await;
                }
            };
            let review_drain = async {
                if let Some(drain) = &deps.review_queue_drain {
                    settled(drain).await;
                }
            };
            let subagents_drain = async {
                if let Some(subagents) = &deps.subagents {
                    settled(&subagents.drain).await;
                }
            };
            futures_util::future::join5(
                closing,
                gateway_drain,
                routine_drain,
                subagents_drain,
                review_drain,
            )
            .await;
            crate::llm::native::access::close_clients(None);
            if let Some(tools) = &deps.tools {
                futures_util::future::join3(
                    settled(&tools.processes),
                    settled(&tools.browser),
                    settled(&tools.mcp),
                )
                .await;
            }
            (deps.release_instance_lock)();
            inner.finished.store(true, Ordering::SeqCst);
            inner.done.notify_waiters();
        })
    }
}

static EXIT: LazyLock<watch::Sender<Option<i32>>> = LazyLock::new(|| watch::channel(None).0);

/// Asks the running server to stop in order and end the process with that code.
pub fn request_exit(code: i32) {
    EXIT.send_replace(Some(code));
}

/// The code the process ends with once someone asks for it: a restart or a signal.
pub async fn exit_requested() -> i32 {
    let mut requested = EXIT.subscribe();
    let wanted = async {
        match requested.wait_for(Option::is_some).await {
            Ok(code) => code.unwrap_or(0),
            Err(_) => std::future::pending().await,
        }
    };
    tokio::select! {
        code = wanted => code,
        _ = tokio::signal::ctrl_c() => 0,
        _ = terminated() => 0,
    }
}

#[cfg(unix)]
async fn terminated() {
    use tokio::signal::unix::{SignalKind, signal};
    match signal(SignalKind::terminate()) {
        Ok(mut signal) => {
            signal.recv().await;
        }
        Err(_) => std::future::pending().await,
    }
}

#[cfg(not(unix))]
async fn terminated() {
    std::future::pending().await
}
