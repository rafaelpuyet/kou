//! Who may talk to this instance. A token per device, stored hashed: what is on disk cannot be
//! replayed. Revoking takes effect on the next request, not on the next restart.
mod device_limits;

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub use super::device_keys::{normalize_public_key, verify_signature};
use kou_protocol::PublicDevice;
use rand::Rng;
use rusqlite::{Connection, OptionalExtension, params};
use sha2::{Digest, Sha256};

use crate::storage::StorageError;

/// Active devices at a time. Revoking one opens the spot for the next.
pub const MAX_DEVICES: i64 = 5;

/// The pairing window an address is measured against.
pub const PAIR_WINDOW_MS: i64 = 60_000;
pub const MAX_PAIR_ATTEMPTS: i64 = 20;

/// Pairing strikes older than the longest backoff window are stale.
pub const PAIR_STRIKE_TTL_MS: i64 = PAIR_WINDOW_MS * 2_i64.pow(4);

const CODE_ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_TTL_MS: i64 = 10 * 60 * 1000;

const DEVICE_COLUMNS: &str = "id, name, token_hash, public_key, created_at, last_seen, revoked_at";

/// A stored device. Only the hash of its token is kept.
#[derive(Debug, Clone)]
pub struct Device {
    pub id: String,
    pub name: String,
    pub token_hash: String,
    /// Ed25519 public key, base64 raw (32 bytes). Null until the app enrolls it.
    pub public_key: Option<String>,
    pub created_at: i64,
    pub last_seen: Option<i64>,
    pub revoked_at: Option<i64>,
}

impl Device {
    pub fn public(&self) -> PublicDevice {
        PublicDevice {
            id: self.id.clone(),
            name: self.name.clone(),
            created_at: self.created_at,
            last_seen: self.last_seen,
            revoked: self.revoked_at.is_some(),
            has_key: self.public_key.is_some(),
        }
    }
}

/// A device that just paired: the token is returned once and never stored in the clear.
#[derive(Debug, Clone)]
pub struct PairedDevice {
    pub token: String,
    pub device: PublicDevice,
}

#[derive(Debug, Clone)]
pub enum PairOutcome {
    Paired(Box<PairedDevice>),
    /// The code is unknown or past its life.
    Unknown,
    /// A live device already enrolls this public key.
    AlreadyLinked,
    /// No room left for another active device.
    Full(i64),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PairAttempt {
    Allowed,
    Refused { retry_after_seconds: i64 },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairCode {
    pub code: String,
    pub expires_at: i64,
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn hash(token: &str) -> String {
    format!("{:x}", Sha256::digest(token.as_bytes()))
}

/// Where the desktop host finds the token it uses to administer paired devices.
pub fn host_admin_token_path(data_dir: &Path) -> std::path::PathBuf {
    data_dir.join("push").join("host-admin.token")
}

/// Devices and pairing codes, in `kou.db` under the state directory.
#[derive(Debug)]
pub struct DeviceStore {
    db: Mutex<Connection>,
}

/// The device store as the gateway's authentication source: a token authenticates while its
/// device is live.
pub struct StoreTokens(pub Arc<DeviceStore>);

impl std::fmt::Debug for StoreTokens {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("StoreTokens")
    }
}

impl crate::gateway::auth::DeviceToken for StoreTokens {
    fn authenticate(&self, token: &str) -> Option<String> {
        self.0
            .authenticate(token, now_ms())
            .ok()
            .flatten()
            .map(|device| device.id)
    }

    fn active_device_ids(&self) -> Option<Vec<String>> {
        self.0.list().ok().map(|devices| {
            devices
                .into_iter()
                .filter(|device| !device.revoked)
                .map(|device| device.id)
                .collect()
        })
    }

    fn verify_signature(&self, token: &str, challenge: &str, signature: Option<&str>) -> bool {
        self.0
            .verify_signature(token, challenge, signature)
            .unwrap_or(false)
    }
}

impl DeviceStore {
    pub fn open(db: Connection) -> Self {
        DeviceStore { db: Mutex::new(db) }
    }

    pub fn in_memory() -> Result<Self, StorageError> {
        let db = Connection::open_in_memory()?;
        crate::storage::schema::push_schema(&db)?;
        Ok(DeviceStore::open(db))
    }

    fn with<T>(
        &self,
        run: impl FnOnce(&Connection) -> Result<T, StorageError>,
    ) -> Result<T, StorageError> {
        let db = self.db.lock().expect("device store");
        run(&db)
    }

    /// A short code the server prints; anyone holding it can pair once, before it expires.
    pub fn new_pair_code(&self, now: i64) -> Result<String, StorageError> {
        self.with(|db| {
            db.execute("DELETE FROM push_codes WHERE expires_at <= ?1", [now])?;
            let mut rng = rand::rng();
            loop {
                let code: String = (0..8)
                    .map(|_| CODE_ALPHABET[rng.random_range(0..CODE_ALPHABET.len())] as char)
                    .collect();
                let taken: Option<i64> = db
                    .query_row("SELECT 1 FROM push_codes WHERE code = ?1", [&code], |row| {
                        row.get(0)
                    })
                    .optional()?;
                if taken.is_some() {
                    continue;
                }
                db.execute(
                    "INSERT INTO push_codes(code, expires_at) VALUES (?1, ?2)",
                    params![code, now + CODE_TTL_MS],
                )?;
                return Ok(code);
            }
        })
    }

    pub fn current_code(&self, now: i64) -> Result<Option<PairCode>, StorageError> {
        self.with(|db| {
            let row: Option<(String, i64)> = db
                .query_row(
                    "SELECT code, expires_at FROM push_codes WHERE expires_at > ?1 ORDER BY rowid DESC LIMIT 1",
                    [now],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()?;
            Ok(row.map(|(code, expires_at)| PairCode { code, expires_at }))
        })
    }

    /// A valid code stays usable if the owner still needs to make room for the device.
    pub fn redeem(
        &self,
        code: &str,
        name: &str,
        public_key: Option<&str>,
        now: i64,
        limit: i64,
    ) -> Result<PairOutcome, StorageError> {
        let wanted = code.trim().to_uppercase();
        self.with(|db| {
            let entry: Option<i64> = db
                .query_row("SELECT expires_at FROM push_codes WHERE code = ?1", [&wanted], |row| row.get(0))
                .optional()?;
            let Some(expires_at) = entry else {
                return Ok(PairOutcome::Unknown);
            };
            if expires_at <= now {
                db.execute("DELETE FROM push_codes WHERE code = ?1", [&wanted])?;
                return Ok(PairOutcome::Unknown);
            }
            let key = normalize_public_key(public_key);
            if let Some(key) = &key {
                let duplicate: Option<i64> = db
                    .query_row(
                        "SELECT 1 FROM push_devices WHERE revoked_at IS NULL AND public_key = ?1 LIMIT 1",
                        [key],
                        |row| row.get(0),
                    )
                    .optional()?;
                if duplicate.is_some() {
                    return Ok(PairOutcome::AlreadyLinked);
                }
            }
            let active: i64 =
                db.query_row("SELECT COUNT(*) FROM push_devices WHERE revoked_at IS NULL", [], |row| row.get(0))?;
            if active >= limit {
                return Ok(PairOutcome::Full(active));
            }
            db.execute("DELETE FROM push_codes WHERE code = ?1", [&wanted])?;

            let mut rng = rand::rng();
            let token: String = (0..32).map(|_| format!("{:02x}", rng.random::<u8>())).collect();
            let id: String = (0..6).map(|_| format!("{:02x}", rng.random::<u8>())).collect();
            let name = {
                let trimmed = name.trim();
                if trimmed.is_empty() { "phone".to_owned() } else { trimmed.to_owned() }
            };
            let token_hash = hash(&token);
            db.execute(
                "INSERT INTO push_devices(id, name, token_hash, public_key, created_at, last_seen, revoked_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, NULL, NULL)",
                params![id, name, token_hash, key, now],
            )?;
            let device = Device {
                id,
                name,
                token_hash,
                public_key: key,
                created_at: now,
                last_seen: None,
                revoked_at: None,
            };
            Ok(PairOutcome::Paired(Box::new(PairedDevice { token, device: device.public() })))
        })
    }

    /// The device a token belongs to, updating when it was last seen.
    pub fn authenticate(
        &self,
        token: &str,
        now: i64,
    ) -> Result<Option<PublicDevice>, StorageError> {
        let Some(device) = self.device_for_token(token)? else {
            return Ok(None);
        };
        self.with(|db| {
            db.execute(
                "UPDATE push_devices SET last_seen = ?1 WHERE id = ?2",
                params![now, device.id],
            )?;
            Ok(Some(PublicDevice {
                last_seen: Some(now),
                ..device.public()
            }))
        })
    }

    /// The app enrolls or rotates its key; it never travels in an approval.
    pub fn set_public_key(
        &self,
        token: &str,
        public_key: Option<&str>,
    ) -> Result<bool, StorageError> {
        let Some(normalized) = normalize_public_key(public_key) else {
            return Ok(false);
        };
        let Some(device) = self.device_for_token(token)? else {
            return Ok(false);
        };
        self.with(|db| {
            db.execute(
                "UPDATE push_devices SET public_key = ?1 WHERE id = ?2",
                params![normalized, device.id],
            )?;
            Ok(true)
        })
    }

    /// Ed25519 over the server challenge. False for no key, revoked device or bad signature.
    pub fn verify_signature(
        &self,
        token: &str,
        challenge: &str,
        signature: Option<&str>,
    ) -> Result<bool, StorageError> {
        let Some(signature) = signature
            .map(str::trim)
            .filter(|signature| !signature.is_empty())
        else {
            return Ok(false);
        };
        let Some(device) = self.device_for_token(token)? else {
            return Ok(false);
        };
        let Some(key) = device.public_key else {
            return Ok(false);
        };
        Ok(verify_signature(&key, challenge, signature))
    }

    fn device_for_token(&self, token: &str) -> Result<Option<Device>, StorageError> {
        if token.is_empty() {
            return Ok(None);
        }
        let token_hash = hash(token);
        self.with(|db| {
            let device = db
                .query_row(
                    &format!("SELECT {DEVICE_COLUMNS} FROM push_devices WHERE revoked_at IS NULL AND token_hash = ?1"),
                    [&token_hash],
                    |row| {
                        Ok(Device {
                            id: row.get(0)?,
                            name: row.get(1)?,
                            token_hash: row.get(2)?,
                            public_key: row.get(3)?,
                            created_at: row.get(4)?,
                            last_seen: row.get(5)?,
                            revoked_at: row.get(6)?,
                        })
                    },
                )
                .optional()?;
            Ok(device)
        })
    }

    pub fn revoke(&self, id: &str, now: i64) -> Result<bool, StorageError> {
        self.with(|db| {
            let changed = db.execute(
                "UPDATE push_devices SET revoked_at = ?1 WHERE id = ?2 AND revoked_at IS NULL",
                params![now, id],
            )?;
            Ok(changed > 0)
        })
    }

    pub fn list(&self) -> Result<Vec<PublicDevice>, StorageError> {
        self.with(|db| {
            let mut statement = db.prepare(&format!(
                "SELECT {DEVICE_COLUMNS} FROM push_devices ORDER BY rowid"
            ))?;
            let rows = statement
                .query_map([], |row| {
                    Ok(Device {
                        id: row.get(0)?,
                        name: row.get(1)?,
                        token_hash: row.get(2)?,
                        public_key: row.get(3)?,
                        created_at: row.get(4)?,
                        last_seen: row.get(5)?,
                        revoked_at: row.get(6)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows.iter().map(Device::public).collect())
        })
    }

    pub fn count(&self) -> Result<i64, StorageError> {
        self.with(|db| {
            let count: i64 = db.query_row(
                "SELECT COUNT(*) FROM push_devices WHERE revoked_at IS NULL",
                [],
                |row| row.get(0),
            )?;
            Ok(count)
        })
    }
}

/// The interval at which expired pairing attempts are swept.
pub const PAIR_CLEANUP_INTERVAL: Duration = Duration::from_secs(5 * 60);
