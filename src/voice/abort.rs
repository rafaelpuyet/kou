use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

/// Minimal cancellation flag shared by long-running voice operations.
#[derive(Debug, Clone, Default)]
pub struct AbortSignal {
    flag: Arc<AtomicBool>,
}

impl AbortSignal {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn abort(&self) {
        self.flag.store(true, Ordering::SeqCst);
    }

    pub fn is_aborted(&self) -> bool {
        self.flag.load(Ordering::SeqCst)
    }

    pub fn throw_if_aborted(&self) -> Result<(), String> {
        if self.is_aborted() {
            Err("The operation was aborted".to_owned())
        } else {
            Ok(())
        }
    }
}
