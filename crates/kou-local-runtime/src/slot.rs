use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

pub const DEFAULT_TTL: Duration = Duration::from_secs(60);

struct SlotState<T> {
    value: Option<Arc<T>>,
    holds: usize,
    pending_evict: bool,
    last_used: Option<Instant>,
    shutdown: bool,
}

struct SlotInner<T> {
    state: Mutex<SlotState<T>>,
    wake: Condvar,
    ttl: Duration,
}

/// Holds a loaded model in memory until it has been idle for `ttl`. Every `get()` resets the
/// idle timer; `hold()` keeps the model loaded while a caller is using it. Eviction drops the
/// value (releasing native ONNX memory) once no caller keeps a reference to it.
pub struct ModelSlot<T> {
    label: String,
    inner: Arc<SlotInner<T>>,
}

/// Keeps the model loaded until dropped or `release()` is called. Releasing while an eviction
/// is pending evicts the value immediately instead of restarting the idle timer.
pub struct HoldGuard<'a, T: Send + Sync + 'static> {
    slot: &'a ModelSlot<T>,
    released: bool,
}

impl<T: Send + Sync + 'static> Drop for HoldGuard<'_, T> {
    fn drop(&mut self) {
        self.release_inner();
    }
}

impl<T: Send + Sync + 'static> HoldGuard<'_, T> {
    pub fn release(mut self) {
        self.release_inner();
    }

    fn release_inner(&mut self) {
        if self.released {
            return;
        }
        self.released = true;
        self.slot.release_hold();
    }
}

impl<T: Send + Sync + 'static> ModelSlot<T> {
    pub fn new(label: impl Into<String>) -> Self {
        Self::with_ttl(label, DEFAULT_TTL)
    }

    /// A zero TTL disables idle eviction (explicit `evict()` still works).
    pub fn with_ttl(label: impl Into<String>, ttl: Duration) -> Self {
        let label = label.into();
        let inner = Arc::new(SlotInner {
            state: Mutex::new(SlotState {
                value: None,
                holds: 0,
                pending_evict: false,
                last_used: None,
                shutdown: false,
            }),
            wake: Condvar::new(),
            ttl,
        });
        if !ttl.is_zero() {
            let thread_inner = Arc::clone(&inner);
            let thread_label = label.clone();
            let _ = std::thread::Builder::new()
                .name(format!("model-slot-{thread_label}"))
                .spawn(move || reaper(thread_inner));
        }
        Self { label, inner }
    }

    pub fn label(&self) -> &str {
        &self.label
    }

    /// Returns the cached value, loading it on first call. A failed load is not cached, so the
    /// next call retries. The idle timer starts once loading completes and no holders remain.
    pub fn get<E>(&self, loader: impl FnOnce() -> Result<T, E>) -> Result<Arc<T>, E> {
        let mut state = lock(&self.inner.state);
        if let Some(value) = state.value.clone() {
            if state.holds == 0 {
                state.last_used = Some(Instant::now());
                self.inner.wake.notify_all();
            }
            return Ok(value);
        }
        state.holds += 1;
        let result = loader();
        match result {
            Ok(value) => {
                let value = Arc::new(value);
                state.value = Some(Arc::clone(&value));
                finish_hold(&self.inner, &mut state);
                Ok(value)
            }
            Err(err) => {
                finish_hold(&self.inner, &mut state);
                Err(err)
            }
        }
    }

    /// Keeps the cached value loaded until the returned guard is released.
    pub fn hold(&self) -> HoldGuard<'_, T> {
        let mut state = lock(&self.inner.state);
        state.holds += 1;
        self.inner.wake.notify_all();
        drop(state);
        HoldGuard {
            slot: self,
            released: false,
        }
    }

    /// Evicts now, or as soon as every in-flight holder releases the slot.
    pub fn evict(&self) {
        let removed = {
            let mut state = lock(&self.inner.state);
            if state.holds > 0 {
                state.pending_evict = true;
                None
            } else {
                state.pending_evict = false;
                state.last_used = None;
                self.inner.wake.notify_all();
                state.value.take()
            }
        };
        drop(removed);
    }

    pub fn loaded(&self) -> bool {
        lock(&self.inner.state).value.is_some()
    }

    fn release_hold(&self) {
        let removed = {
            let mut state = lock(&self.inner.state);
            state.holds = state.holds.saturating_sub(1);
            if state.holds == 0 {
                if state.pending_evict {
                    state.pending_evict = false;
                    state.last_used = None;
                    state.value.take()
                } else {
                    if state.value.is_some() {
                        state.last_used = Some(Instant::now());
                    }
                    self.inner.wake.notify_all();
                    None
                }
            } else {
                None
            }
        };
        drop(removed);
    }
}

impl<T> Drop for ModelSlot<T> {
    fn drop(&mut self) {
        let mut state = lock(&self.inner.state);
        state.shutdown = true;
        self.inner.wake.notify_all();
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

fn finish_hold<T>(inner: &SlotInner<T>, state: &mut SlotState<T>) {
    state.holds = state.holds.saturating_sub(1);
    if state.holds == 0 {
        if state.pending_evict {
            state.pending_evict = false;
            state.last_used = None;
            let removed = state.value.take();
            drop(removed);
        } else {
            if state.value.is_some() {
                state.last_used = Some(Instant::now());
            }
            inner.wake.notify_all();
        }
    }
}

fn reaper<T: Send + Sync + 'static>(inner: Arc<SlotInner<T>>) {
    loop {
        let expired = {
            let mut state = lock(&inner.state);
            loop {
                if state.shutdown {
                    return;
                }
                let Some(last_used) = state.last_used else {
                    state = inner.wake.wait(state).unwrap_or_else(|e| e.into_inner());
                    continue;
                };
                if state.value.is_none() || state.holds > 0 {
                    state = inner.wake.wait(state).unwrap_or_else(|e| e.into_inner());
                    continue;
                }
                let deadline = last_used + inner.ttl;
                let now = Instant::now();
                if now >= deadline {
                    state.last_used = None;
                    break state.value.take();
                }
                let wait = deadline.saturating_duration_since(now);
                let (guard, _) = inner
                    .wake
                    .wait_timeout(state, wait)
                    .unwrap_or_else(|e| e.into_inner());
                state = guard;
            }
        };
        drop(expired);
    }
}
