//! Injectable refs used to attach the routine executor and job sync to the running app.
use std::sync::{Arc, Mutex};

use crate::routine::{RoutineExecuteFn, RoutineJob};

pub type RoutineSyncFn = Arc<dyn Fn(Vec<RoutineJob>) + Send + Sync>;
pub type RoutineStopFn = Arc<dyn Fn() + Send + Sync>;
pub type RoutineDrainFn =
    Arc<dyn Fn() -> futures_util::future::BoxFuture<'static, ()> + Send + Sync>;

/// Late-bound executor and job sync slots shared between setup and the gateway.
#[derive(Clone, Default)]
pub struct RoutineRefs {
    executor: Arc<Mutex<Option<RoutineExecuteFn>>>,
    sync: Arc<Mutex<Option<RoutineSyncFn>>>,
    stop: Arc<Mutex<Option<RoutineStopFn>>>,
    drain: Arc<Mutex<Option<RoutineDrainFn>>>,
}

impl RoutineRefs {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_executor(&self, executor: RoutineExecuteFn) {
        if let Ok(mut slot) = self.executor.lock() {
            *slot = Some(executor);
        }
    }

    pub fn executor(&self) -> Option<RoutineExecuteFn> {
        self.executor.lock().ok().and_then(|slot| slot.clone())
    }

    pub fn set_sync(&self, sync: RoutineSyncFn) {
        if let Ok(mut slot) = self.sync.lock() {
            *slot = Some(sync);
        }
    }

    pub fn sync_records(&self, records: Vec<RoutineJob>) {
        if let Some(sync) = self.sync.lock().ok().and_then(|slot| slot.clone()) {
            sync(records);
        }
    }

    pub fn set_stop(&self, stop: RoutineStopFn) {
        if let Ok(mut slot) = self.stop.lock() {
            *slot = Some(stop);
        }
    }

    pub fn stop(&self) {
        if let Some(stop) = self.stop.lock().ok().and_then(|slot| slot.clone()) {
            stop();
        }
    }

    pub fn set_drain(&self, drain: RoutineDrainFn) {
        if let Ok(mut slot) = self.drain.lock() {
            *slot = Some(drain);
        }
    }

    pub fn drain(&self) -> futures_util::future::BoxFuture<'static, ()> {
        let drain = self.drain.lock().ok().and_then(|slot| slot.clone());
        Box::pin(async move {
            if let Some(drain) = drain {
                drain().await;
            }
        })
    }
}

/// Picks the channel used for system notices and wakers: push first, then gateway's default.
pub fn system_channel_of(channels: &[String]) -> String {
    if channels.iter().any(|name| name == "push") {
        "push".to_owned()
    } else {
        channels
            .first()
            .cloned()
            .unwrap_or_else(|| "push".to_owned())
    }
}
