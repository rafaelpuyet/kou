//! On-disk tunnel identity and pending provisioning records.
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use chrono::{DateTime, SecondsFormat, Utc};
use rcgen::{CertificateParams, DnType, KeyPair, PKCS_ECDSA_P256_SHA256};
use serde_json::{Value, json};

use crate::atomic::write_atomic;

pub const PROFILE: &str = "default";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Identity {
    pub id: String,
    pub hostname: String,
    pub token: String,
    pub private_key: String,
    pub certificate: String,
    pub chain: String,
    pub certificate_expiry: DateTime<Utc>,
}

#[derive(Clone, Debug)]
pub struct Pending {
    pub id: String,
    pub hostname: String,
    pub token: String,
    pub private_key: String,
    pub csr: String,
}

pub fn profile_dir(data_dir: &Path, profile: &str) -> PathBuf {
    data_dir.join("push").join("opentunnel").join(profile)
}

fn restrict_permissions(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    let _ = path;
}

fn prepare_dir(dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dir)
        .map_err(|error| format!("Failed to create {}: {error}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

fn write_file(path: &Path, contents: &str) -> Result<(), String> {
    write_atomic(path, contents)
        .map_err(|error| format!("Failed to write {}: {error}", path.display()))?;
    restrict_permissions(path);
    Ok(())
}

fn read_optional(path: &Path) -> Result<Option<String>, String> {
    match fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("Failed to read {}: {error}", path.display())),
    }
}

fn required_text(value: &Value, field: &str, label: &str) -> Result<String, String> {
    value
        .get(field)
        .and_then(Value::as_str)
        .map(str::to_owned)
        .filter(|text| !text.is_empty())
        .ok_or_else(|| format!("Invalid {label}: missing '{field}'"))
}

pub fn load_identity(dir: &Path) -> Result<Option<Identity>, String> {
    let Some(metadata) = read_optional(&dir.join("tunnel.json"))? else {
        return Ok(None);
    };
    let token = read_optional(&dir.join("token"))?;
    let private_key = read_optional(&dir.join("private-key.pem"))?;
    let certificate = read_optional(&dir.join("certificate.pem"))?;
    let chain = read_optional(&dir.join("chain.pem"))?;
    let (Some(token), Some(private_key), Some(certificate), Some(chain)) =
        (token, private_key, certificate, chain)
    else {
        return Err(format!("Incomplete tunnel identity for {PROFILE}"));
    };
    let token = token.trim().to_owned();
    if token.is_empty() || private_key.trim().is_empty() || certificate.trim().is_empty() {
        return Err(format!("Incomplete tunnel identity for {PROFILE}"));
    }
    let value: Value =
        serde_json::from_str(&metadata).map_err(|error| format!("Invalid tunnel.json: {error}"))?;
    let id = required_text(&value, "id", "tunnel.json")?;
    let hostname = required_text(&value, "hostname", "tunnel.json")?;
    let expiry_raw = required_text(&value, "certificateExpiry", "tunnel.json")?;
    let certificate_expiry = DateTime::parse_from_rfc3339(&expiry_raw)
        .map(|parsed| parsed.with_timezone(&Utc))
        .map_err(|error| format!("Invalid certificate expiry '{expiry_raw}': {error}"))?;
    Ok(Some(Identity {
        id,
        hostname,
        token,
        private_key,
        certificate,
        chain,
        certificate_expiry,
    }))
}

pub fn save_identity(dir: &Path, identity: &Identity) -> Result<(), String> {
    prepare_dir(dir)?;
    let metadata = json!({
        "id": identity.id,
        "hostname": identity.hostname,
        "certificateExpiry": identity
            .certificate_expiry
            .to_rfc3339_opts(SecondsFormat::Millis, true),
    });
    let text = serde_json::to_string_pretty(&metadata)
        .map_err(|error| format!("Failed to encode tunnel.json: {error}"))?;
    write_file(&dir.join("tunnel.json"), &text)?;
    write_file(&dir.join("token"), &format!("{}\n", identity.token))?;
    write_file(&dir.join("private-key.pem"), &identity.private_key)?;
    write_file(&dir.join("certificate.pem"), &identity.certificate)?;
    write_file(&dir.join("chain.pem"), &identity.chain)?;
    match fs::remove_file(dir.join("pending.json")) {
        Ok(()) => {}
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => {
            return Err(format!(
                "Failed to remove {}: {error}",
                dir.join("pending.json").display()
            ));
        }
    }
    Ok(())
}

pub fn load_pending(dir: &Path) -> Result<Option<Pending>, String> {
    let Some(metadata) = read_optional(&dir.join("pending.json"))? else {
        return Ok(None);
    };
    let token = read_optional(&dir.join("token"))?;
    let private_key = read_optional(&dir.join("private-key.pem"))?;
    let (Some(token), Some(private_key)) = (token, private_key) else {
        return Err(format!("Incomplete pending tunnel identity for {PROFILE}"));
    };
    let token = token.trim().to_owned();
    if token.is_empty() || private_key.trim().is_empty() {
        return Err(format!("Incomplete pending tunnel identity for {PROFILE}"));
    }
    let value: Value = serde_json::from_str(&metadata)
        .map_err(|error| format!("Invalid pending.json: {error}"))?;
    Ok(Some(Pending {
        id: required_text(&value, "id", "pending.json")?,
        hostname: required_text(&value, "hostname", "pending.json")?,
        token,
        private_key,
        csr: required_text(&value, "csr", "pending.json")?,
    }))
}

pub fn save_pending(dir: &Path, pending: &Pending) -> Result<(), String> {
    prepare_dir(dir)?;
    write_file(&dir.join("token"), &format!("{}\n", pending.token))?;
    write_file(&dir.join("private-key.pem"), &pending.private_key)?;
    let metadata = json!({
        "id": pending.id,
        "hostname": pending.hostname,
        "csr": pending.csr,
    });
    let text = serde_json::to_string_pretty(&metadata)
        .map_err(|error| format!("Failed to encode pending.json: {error}"))?;
    write_file(&dir.join("pending.json"), &text)
}

/// Generates a P-256 key in PKCS#8 PEM and a CSR for the hostname and its wildcard.
pub fn generate_key_and_csr(hostname: &str) -> Result<(String, String), String> {
    let key = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256)
        .map_err(|error| format!("Failed to generate certificate key: {error}"))?;
    let mut params = CertificateParams::new(vec![hostname.to_string(), format!("*.{hostname}")])
        .map_err(|error| format!("Failed to prepare certificate request: {error}"))?;
    params.distinguished_name.push(DnType::CommonName, hostname);
    let request = params
        .serialize_request(&key)
        .map_err(|error| format!("Failed to generate certificate request: {error}"))?;
    let csr = request
        .pem()
        .map_err(|error| format!("Failed to encode certificate request: {error}"))?;
    let key_pem = key.serialize_pem();
    if !csr.contains("-----BEGIN CERTIFICATE REQUEST-----")
        || !key_pem.contains("-----BEGIN PRIVATE KEY-----")
    {
        return Err("Generated certificate request or key has an unexpected format".into());
    }
    Ok((key_pem, csr))
}
