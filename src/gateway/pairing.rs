//! Pairing and device administration over the push store: the routes stop answering
//! "not available" once one of these is attached to the gateway state.
use std::sync::Arc;
use std::time::Duration;

use axum::http::StatusCode;
use kou_protocol::{
    DeviceKeyResponse, DeviceListResponse, DeviceRevokeResponse, NotifyInfoResponse, PairRequest,
    PairResponse, PublicDevice,
};

use super::devices::{
    DeviceStore, MAX_DEVICES, PairAttempt, PairOutcome, host_admin_token_path, now_ms,
};
use super::router::{DeviceAdmin, PairError, Pairing};

/// How often expired pairing attempts are swept.
const CLEANUP_EVERY: Duration = Duration::from_secs(5 * 60);

#[derive(Debug)]
pub struct PushPairing {
    store: Arc<DeviceStore>,
    instance_id: String,
    relay: String,
    public_key: String,
    server_name: Option<String>,
}

impl PushPairing {
    pub fn new(
        store: Arc<DeviceStore>,
        instance_id: impl Into<String>,
        public_key: impl Into<String>,
    ) -> Self {
        PushPairing {
            store,
            instance_id: instance_id.into(),
            relay: String::new(),
            public_key: public_key.into(),
            server_name: None,
        }
    }

    pub fn with_relay(mut self, relay: impl Into<String>) -> Self {
        self.relay = relay.into();
        self
    }

    pub fn with_server_name(mut self, name: Option<String>) -> Self {
        self.server_name = name;
        self
    }

    fn error(status: StatusCode, message: impl Into<String>) -> PairError {
        PairError {
            status,
            message: message.into(),
            retry_after: None,
        }
    }
}

impl Pairing for PushPairing {
    fn check_pair_attempt(&self, address: &str) -> Result<(), PairError> {
        match self
            .store
            .consume_pair_attempt(address, now_ms())
            .map_err(|error| Self::error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?
        {
            PairAttempt::Allowed => Ok(()),
            PairAttempt::Refused {
                retry_after_seconds,
            } => Err(PairError {
                status: StatusCode::TOO_MANY_REQUESTS,
                message: "Too many pairing attempts. Try again shortly.".to_owned(),
                retry_after: Some(retry_after_seconds),
            }),
        }
    }

    fn pair(&self, request: PairRequest) -> Result<PairResponse, PairError> {
        let now = now_ms();
        let store = self.store.as_ref();
        let code = request.code.unwrap_or_default();
        let name = request
            .name
            .map(|name| name.trim().to_owned())
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| "phone".to_owned());
        let outcome = store
            .redeem(
                &code,
                &name,
                request.public_key.as_deref(),
                now,
                MAX_DEVICES,
            )
            .map_err(|error| Self::error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;
        match outcome {
            PairOutcome::Paired(paired) => Ok(PairResponse {
                token: paired.token.clone(),
                device: paired.device.clone(),
                server: self.server_name.clone(),
                name: None,
                instance_id: Some(self.instance_id.clone()),
            }),
            PairOutcome::Unknown => Err(Self::error(
                StatusCode::UNAUTHORIZED,
                "invalid or expired code",
            )),
            PairOutcome::AlreadyLinked => Err(Self::error(StatusCode::CONFLICT, "already_linked")),
            PairOutcome::Full(_) => Err(Self::error(StatusCode::CONFLICT, "full")),
        }
    }

    fn notify_info(&self) -> NotifyInfoResponse {
        NotifyInfoResponse {
            public_key: self.public_key.clone(),
            instance_id: self.instance_id.clone(),
            relay: self.relay.clone(),
        }
    }

    fn notify_register(
        &self,
        token: Option<String>,
        key: Option<String>,
    ) -> Result<DeviceKeyResponse, PairError> {
        let token = token.unwrap_or_default();
        let registered = self
            .store
            .set_public_key(&token, key.as_deref())
            .map_err(|error| Self::error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;
        Ok(DeviceKeyResponse {
            ok: registered,
            public_key: self.public_key.clone(),
            instance_id: self.instance_id.clone(),
        })
    }

    fn set_device_key(&self, token: &str, key: Option<&str>) -> Result<bool, PairError> {
        self.store
            .set_public_key(token, key)
            .map_err(|error| Self::error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))
    }

    fn current_pair_code(&self) -> Option<super::devices::PairCode> {
        self.store.current_code(now_ms()).ok().flatten()
    }

    fn announce_pairing(&self) -> Option<super::devices::PairCode> {
        let now = now_ms();
        let code = self.store.new_pair_code(now).ok()?;
        Some(super::devices::PairCode {
            code,
            expires_at: now + 10 * 60 * 1000,
        })
    }
}

#[derive(Debug)]
pub struct PushDevices {
    store: Arc<DeviceStore>,
}

impl PushDevices {
    pub fn new(store: Arc<DeviceStore>) -> Self {
        PushDevices { store }
    }
}

impl DeviceAdmin for PushDevices {
    fn list(&self) -> DeviceListResponse {
        let devices = self.store.list().unwrap_or_default();
        DeviceListResponse { devices }
    }

    fn revoke(&self, id: Option<&str>) -> Result<DeviceRevokeResponse, PairError> {
        let Some(id) = id.filter(|id| !id.trim().is_empty()) else {
            return Err(PairError {
                status: StatusCode::BAD_REQUEST,
                message: "missing device id".to_owned(),
                retry_after: None,
            });
        };
        self.store
            .revoke(id, now_ms())
            .map(|revoked| DeviceRevokeResponse { ok: revoked })
            .map_err(|error| PairError {
                status: StatusCode::INTERNAL_SERVER_ERROR,
                message: error.to_string(),
                retry_after: None,
            })
    }
}

/// A device list that only ever holds what the store knows, for the admin route's default.
pub fn empty_devices() -> Vec<PublicDevice> {
    Vec::new()
}

/// Reads the host admin token the desktop host keeps, if the installation has one.
pub fn read_host_admin_token(data_dir: &std::path::Path) -> Option<String> {
    std::fs::read_to_string(host_admin_token_path(data_dir))
        .ok()
        .map(|token| token.trim().to_owned())
        .filter(|token| !token.is_empty())
}

/// The sweep the store needs so old pairing attempts stop counting.
pub async fn cleanup_pair_attempts(store: Arc<DeviceStore>) {
    loop {
        let _ = store.cleanup_pair_limits(now_ms());
        tokio::time::sleep(CLEANUP_EVERY).await;
    }
}
