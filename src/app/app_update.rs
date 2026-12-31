//! Update wiring for the app: resolves the feed and builds the shared update service.
use std::sync::Arc;

use crate::update::{
    UpdateService, UpdateServiceOptions, resolve_update_feed_url, resolve_update_feed_url_with,
};

pub use crate::update::{ApplyFn, CanApplyFn};

#[derive(Clone)]
pub struct UpdateWiring {
    pub service: Arc<UpdateService>,
}

impl UpdateWiring {
    pub async fn status(&self, force: bool) -> kou_protocol::UpdateStatus {
        self.service.status(force).await
    }

    pub async fn apply(&self) -> Result<kou_protocol::UpdateStatus, crate::update::UpdateError> {
        self.service.apply().await
    }
}

/// Builds the update wiring from the environment and optional injectable options.
pub fn create_update_wiring(options: UpdateServiceOptions) -> UpdateWiring {
    let mut options = options;
    if options.feed_url.is_none() {
        options.feed_url = Some(resolve_update_feed_url_from_env());
    }
    UpdateWiring {
        service: Arc::new(UpdateService::new(options)),
    }
}

fn resolve_update_feed_url_from_env() -> String {
    if let Ok(value) = std::env::var("KOU_UPDATE_FEED_URL") {
        return resolve_update_feed_url(Some(&value));
    }
    resolve_update_feed_url_with(None, |name| std::env::var(name).ok())
}
