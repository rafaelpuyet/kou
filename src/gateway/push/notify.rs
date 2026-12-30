//! Notification devices and payloads for the phone. The persisted file keeps the instance key,
//! relay identity and registered phones; validation and payload shape match the client contract.
pub mod transport;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use rand::Rng;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::gateway::auth::DeviceToken;
use crate::gateway::devices::now_ms;

pub use transport::{
    DEFAULT_RELAY, PlainTestSealer, RelayHttp, RelayIdentity, RelayTransport, Sealer,
};

const MAX_BODY: usize = 200;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotifyDevice {
    pub device_id: String,
    pub fcm_token: String,
    pub public_key: String,
    pub relay_device_id: String,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NotifyFile {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    private_jwk: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    public_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    relay: Option<RelayIdentity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    devices: Option<Vec<NotifyDevice>>,
}

pub struct NotifyService {
    path: PathBuf,
    file: Mutex<NotifyFile>,
    devices: Arc<dyn DeviceToken>,
    relay_url: String,
    transport: Arc<dyn RelayTransport>,
    sealer: Arc<dyn Sealer>,
    relay_failed: Mutex<bool>,
}

impl NotifyService {
    pub fn new(
        data_dir: impl AsRef<Path>,
        devices: Arc<dyn DeviceToken>,
        relay_url: impl Into<String>,
    ) -> Self {
        let relay_url: String = relay_url.into();
        let transport: Arc<dyn RelayTransport> = Arc::new(RelayHttp::new(relay_url.clone()));
        let path = data_dir.as_ref().join("push").join("notify.json");
        let (file, key) = prepare_file(&path, load_file(&path));
        let sealer: Arc<dyn Sealer> = Arc::new(transport::P256Sealer::new(key));
        Self::from_parts(path, file, devices, relay_url, transport, sealer)
    }

    pub fn with_transport(
        data_dir: impl AsRef<Path>,
        devices: Arc<dyn DeviceToken>,
        relay_url: impl Into<String>,
        transport: Arc<dyn RelayTransport>,
        sealer: Arc<dyn Sealer>,
    ) -> Self {
        let relay_url: String = relay_url.into();
        let path = data_dir.as_ref().join("push").join("notify.json");
        let (file, _key) = prepare_file(&path, load_file(&path));
        Self::from_parts(path, file, devices, relay_url, transport, sealer)
    }

    fn from_parts(
        path: PathBuf,
        file: NotifyFile,
        devices: Arc<dyn DeviceToken>,
        relay_url: String,
        transport: Arc<dyn RelayTransport>,
        sealer: Arc<dyn Sealer>,
    ) -> Self {
        NotifyService {
            path,
            file: Mutex::new(file),
            devices,
            relay_url,
            transport,
            sealer,
            relay_failed: Mutex::new(false),
        }
    }

    pub fn public_key(&self) -> String {
        self.file
            .lock()
            .expect("notify")
            .public_key
            .clone()
            .unwrap_or_default()
    }

    pub fn relay(&self) -> String {
        self.relay_url.clone()
    }

    pub fn relay_id(&self) -> String {
        self.file
            .lock()
            .expect("notify")
            .relay
            .as_ref()
            .map(|relay| relay.id.clone())
            .unwrap_or_default()
    }

    pub fn devices_snapshot(&self) -> Vec<NotifyDevice> {
        self.file
            .lock()
            .expect("notify")
            .devices
            .clone()
            .unwrap_or_default()
    }

    async fn ensure_instance(&self) -> Result<RelayIdentity, String> {
        let existing = self.file.lock().expect("notify").relay.clone();
        if let Some(relay) = existing {
            return Ok(relay);
        }
        let relay = self.transport.create_instance().await?;
        let mut file = self.file.lock().expect("notify");
        file.relay = Some(relay.clone());
        save_file(&self.path, &file)?;
        Ok(relay)
    }

    /// The phone sends its push token and public key; both are validated and stored.
    pub async fn register(&self, device_token: &str, fcm_token: &str, public_key: &str) -> bool {
        let Some(device) = self.devices.authenticate(device_token) else {
            return false;
        };
        let Some(key) = valid_public_key(public_key) else {
            return false;
        };
        let token = fcm_token.trim();
        if token.is_empty() {
            return false;
        }
        let Ok(instance) = self.ensure_instance().await else {
            return false;
        };
        let existing = self
            .devices_snapshot()
            .into_iter()
            .find(|item| item.device_id == device);
        let relay_device_id = existing
            .map(|item| item.relay_device_id)
            .unwrap_or_else(random_uuid);
        if self
            .transport
            .put_device(&instance, &relay_device_id, token, &key)
            .await
            .is_err()
        {
            return false;
        }
        let next = NotifyDevice {
            device_id: device,
            fcm_token: token.to_owned(),
            public_key: key,
            relay_device_id,
            updated_at: now_ms(),
        };
        let mut file = self.file.lock().expect("notify");
        let mut rest = file.devices.take().unwrap_or_default();
        rest.retain(|item| item.device_id != next.device_id);
        rest.push(next);
        file.devices = Some(rest);
        let _ = save_file(&self.path, &file);
        *self.relay_failed.lock().expect("notify") = false;
        true
    }

    pub async fn unregister(&self, device_id: &str) {
        let pending = {
            let mut file = self.file.lock().expect("notify");
            let Some(devices) = file.devices.as_mut() else {
                return;
            };
            let Some(target) = devices
                .iter()
                .find(|item| item.device_id == device_id)
                .cloned()
            else {
                return;
            };
            devices.retain(|item| item.device_id != device_id);
            let _ = save_file(&self.path, &file);
            file.relay.clone().map(|relay| (relay, target))
        };
        if let Some((instance, target)) = pending {
            let _ = self
                .transport
                .delete_device(&instance, &target.relay_device_id)
                .await;
        }
    }

    /// Sends a notification envelope to every active registered phone.
    pub async fn notify(
        &self,
        text: &str,
        event_id: i64,
        kind: &str,
        extra: &Map<String, Value>,
        session_name: Option<&str>,
    ) {
        let all = self.devices_snapshot();
        if all.is_empty() {
            return;
        }
        let active_ids = self.devices.active_device_ids();
        let (targets, dropped): (Vec<NotifyDevice>, Vec<NotifyDevice>) = match active_ids {
            Some(ids) => all
                .into_iter()
                .partition(|device| ids.contains(&device.device_id)),
            None => (all, Vec::new()),
        };
        let relay = if !dropped.is_empty() {
            let mut file = self.file.lock().expect("notify");
            file.devices = Some(targets.clone());
            let _ = save_file(&self.path, &file);
            file.relay.clone()
        } else {
            None
        };
        if !dropped.is_empty()
            && let Some(instance) = relay
        {
            for device in &dropped {
                let _ = self
                    .transport
                    .delete_device(&instance, &device.relay_device_id)
                    .await;
            }
        }
        let body: String = text
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(MAX_BODY)
            .collect();
        if body.is_empty() || targets.is_empty() {
            return;
        }
        let Ok(instance) = self.ensure_instance().await else {
            return;
        };
        let mut payload = Map::new();
        payload.insert("title".to_owned(), Value::String("kou".to_owned()));
        payload.insert("body".to_owned(), Value::String(body));
        payload.insert("kind".to_owned(), Value::String(kind.to_owned()));
        payload.insert("eventId".to_owned(), Value::Number(event_id.into()));
        payload.insert("at".to_owned(), Value::Number(now_ms().into()));
        if let Some(name) = session_name.map(str::trim).filter(|name| !name.is_empty()) {
            payload.insert("sessionName".to_owned(), Value::String(name.to_owned()));
        }
        for (key, value) in extra {
            payload.insert(key.clone(), value.clone());
        }
        let plaintext = serde_json::to_vec(&Value::Object(payload)).unwrap_or_default();
        let mut failed = false;
        for device in targets {
            let reference = random_uuid();
            let Ok(sealed) = self.sealer.seal(&device.public_key, &plaintext, &reference) else {
                failed = true;
                continue;
            };
            if self
                .transport
                .wake(&instance, &device.relay_device_id, &reference, &sealed)
                .await
                .is_err()
            {
                failed = true;
            }
        }
        *self.relay_failed.lock().expect("notify") = failed;
    }
}

/// Fires a notification through the instance's push service without blocking the caller.
pub fn notify_async(
    state: &crate::gateway::router::GatewayState,
    text: impl Into<String>,
    event_id: i64,
    kind: &'static str,
    extra: Map<String, Value>,
) {
    let Some(service) = state.push_runtime().notify(state) else {
        return;
    };
    let session_name = extra
        .get("sessionId")
        .and_then(Value::as_str)
        .and_then(|session| super::messages::session_name(state, session));
    let text = text.into();
    drop(tokio::spawn(async move {
        service
            .notify(&text, event_id, kind, &extra, session_name.as_deref())
            .await;
    }));
}

/// An uncompressed P-256 key is 65 bytes starting with 0x04, sent as base64url.
pub fn valid_public_key(value: &str) -> Option<String> {
    transport::normalize_public_key(value)
}

fn prepare_file(path: &Path, mut file: NotifyFile) -> (NotifyFile, transport::InstanceKey) {
    let existing = file
        .private_jwk
        .as_ref()
        .and_then(transport::InstanceKey::from_jwk);
    let valid = existing.is_some();
    let key = existing.unwrap_or_else(transport::InstanceKey::generate);
    let public_key = key.public_key();
    if !valid || file.public_key.as_deref() != Some(public_key.as_str()) {
        file.private_jwk = Some(key.to_jwk());
        file.public_key = Some(public_key);
        let _ = save_file(path, &file);
    }
    (file, key)
}

fn random_uuid() -> String {
    let mut bytes = [0u8; 16];
    rand::rng().fill(&mut bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

fn load_file(path: &Path) -> NotifyFile {
    match fs::read_to_string(path) {
        Ok(raw) => serde_json::from_str(&raw).unwrap_or_default(),
        Err(_) => NotifyFile::default(),
    }
}

fn save_file(path: &Path, file: &NotifyFile) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let mut text = serde_json::to_string_pretty(file).map_err(|error| error.to_string())?;
    text.push('\n');
    crate::atomic::write_atomic(path, &text).map_err(|error| error.to_string())
}
