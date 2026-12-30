//! Browser session construction for the composed runtime.
use std::path::Path;
use std::sync::Arc;

use crate::tools::browser::{BrowserLaunchOptions, BrowserSession, SessionDeps};

pub(super) fn browser_session(data_dir: &Path) -> Arc<BrowserSession> {
    Arc::new(BrowserSession::with_options(
        BrowserLaunchOptions {
            profile_dir: data_dir.join("browser-profile"),
            ..BrowserLaunchOptions::default()
        },
        SessionDeps {
            tabs_path: Some(data_dir.join("browser-tabs.json")),
            ..SessionDeps::default()
        },
    ))
}
