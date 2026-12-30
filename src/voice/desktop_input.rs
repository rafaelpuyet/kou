//! The window a dictation is written into.
use std::sync::Arc;

use crate::tools::computer::{ComputerBackend, create_default_backend, restore_foreground_window};
use crate::voice::abort::AbortSignal;
use crate::voice::cohere_transcribe::BoxFuture;

pub trait DesktopInput: Send + Sync {
    fn is_available(&self) -> bool;
    fn foreground_window(&self) -> Option<u64>;
    fn focus_window<'a>(&'a self, window: u64) -> BoxFuture<'a, bool>;
    fn paste_text<'a>(
        &'a self,
        window: u64,
        text: &'a str,
        signal: Option<&'a AbortSignal>,
    ) -> BoxFuture<'a, Result<(), String>>;
}

pub struct SystemDesktopInput {
    backend: Arc<dyn ComputerBackend>,
}

impl SystemDesktopInput {
    pub fn new() -> Self {
        SystemDesktopInput {
            backend: create_default_backend(),
        }
    }
}

impl Default for SystemDesktopInput {
    fn default() -> Self {
        Self::new()
    }
}

impl DesktopInput for SystemDesktopInput {
    fn is_available(&self) -> bool {
        self.backend.platform() == "win32" && self.backend.available()
    }

    fn foreground_window(&self) -> Option<u64> {
        self.backend.foreground_window()
    }

    fn focus_window<'a>(&'a self, window: u64) -> BoxFuture<'a, bool> {
        Box::pin(restore_foreground_window(self.backend.as_ref(), window))
    }

    #[cfg(windows)]
    fn paste_text<'a>(
        &'a self,
        window: u64,
        text: &'a str,
        signal: Option<&'a AbortSignal>,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let aborted = || signal.map_or(Ok(()), AbortSignal::throw_if_aborted);
            crate::tools::computer::paste_text(self.backend.as_ref(), text, window, &aborted).await
        })
    }

    #[cfg(not(windows))]
    fn paste_text<'a>(
        &'a self,
        _window: u64,
        _text: &'a str,
        _signal: Option<&'a AbortSignal>,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async { Err("this computer cannot paste".to_owned()) })
    }
}
