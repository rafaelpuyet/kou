// Bridge between the server and the Windows desktop host that owns the update. The desktop
// app publishes its update status and polls for requests; the server only relays them so the
// Android button can update a desktop instance the same way it updates Linux or Docker.
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use kou_protocol::{UpdateState, UpdateStatus};

use crate::atomic::write_atomic;

use super::{PRODUCT_VERSION, UpdateError, now_ms};

/// True when the server runs under the desktop host that owns updates.
pub fn desktop_host_enabled() -> bool {
    std::env::var("KOU_DESKTOP_HOST").is_ok_and(|value| value == "1")
}

pub struct DesktopBridge {
    data_dir: PathBuf,
    is_busy: Arc<dyn Fn() -> bool + Send + Sync>,
}

impl DesktopBridge {
    pub fn new(
        data_dir: impl Into<PathBuf>,
        is_busy: impl Fn() -> bool + Send + Sync + 'static,
    ) -> Self {
        Self {
            data_dir: data_dir.into(),
            is_busy: Arc::new(is_busy),
        }
    }

    fn update_dir(&self) -> PathBuf {
        self.data_dir.join("update")
    }

    fn read_status(&self) -> UpdateStatus {
        let status_file = self.update_dir().join("status.json");
        if let Ok(raw) = fs::read_to_string(status_file)
            && let Ok(status) = serde_json::from_str::<UpdateStatus>(&raw)
        {
            return status;
        }
        UpdateStatus {
            current: PRODUCT_VERSION.to_owned(),
            latest: None,
            available: false,
            notes: None,
            can_update: false,
            state: UpdateState::Idle,
            busy: None,
            error: None,
            checked_at: None,
        }
    }

    pub fn status(&self) -> UpdateStatus {
        let mut status = self.read_status();
        status.busy = Some((self.is_busy)());
        status
    }

    pub fn apply(&self) -> Result<UpdateStatus, UpdateError> {
        let status = self.read_status();
        if !status.available {
            return Err(UpdateError::new("No update is available."));
        }
        let dir = self.update_dir();
        fs::create_dir_all(&dir).map_err(|error| UpdateError::new(error.to_string()))?;
        let request = format!("{{\"at\":{}}}", now_ms());
        write_atomic(&Path::new(&dir).join("request.json"), &request)
            .map_err(|error| UpdateError::new(error.to_string()))?;
        Ok(UpdateStatus {
            state: UpdateState::Applying,
            ..status
        })
    }
}
