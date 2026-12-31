//! `kou pair`: shows the live pairing code with a scannable QR when a public URL is known.
use std::fs;
use std::path::Path;

use qrcode::QrCode;
use qrcode::render::unicode::Dense1x2;
use serde_json::Value;

use super::{CliError, CliOptions, CliOutcome, iso_from_ms, load_settings};
use crate::gateway::devices::{DeviceStore, now_ms};
use crate::storage::open_db;

const NO_CURRENT_CODE: &str = "No current pairing code: the server is not running or its code expired. Start kou and run `kou pair` again.";
const NO_URL_HINT: &str = "No public URL configured: set gateway.push.publicUrl or enable gateway.push.openTunnel, or use the server address with the code above.";
const TUNNEL_NOT_READY_HINT: &str = "The tunnel is enabled but its public URL is not ready yet. Wait a moment and run `kou pair` again, or check the server log or Settings (Remote) for the address.";

pub(super) fn pair(cwd: &Path, options: &CliOptions) -> Result<CliOutcome, CliError> {
    let settings = load_settings(cwd)?;
    let db = open_db(&settings.data_dir).map_err(|error| CliError::message(error.to_string()))?;
    let store = DeviceStore::open(db);
    let Some(current) = store
        .current_code(now_ms())
        .map_err(|error| CliError::message(error.to_string()))?
    else {
        return Err(CliError::message(NO_CURRENT_CODE));
    };
    let configured = options
        .public_url
        .as_deref()
        .or(settings.public_url.as_deref())
        .map(|value| value.trim().trim_end_matches('/'))
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    let url = configured.or_else(|| tunnel_url_from_disk(&settings.data_dir));
    let expires = iso_from_ms(current.expires_at);
    if let Some(url) = url {
        let target = format!("{url}/pair?code={}", current.code);
        let qr = render_qr(&target)?;
        return Ok(CliOutcome::Print(format!(
            "{qr}\nPair phone (one use, 10 minutes): {target}\nCode: {}\nExpires: {expires}",
            current.code
        )));
    }
    let open_tunnel = options
        .open_tunnel
        .or(settings.open_tunnel)
        .unwrap_or(false);
    let hint = if remote_access_enabled(&settings.data_dir, open_tunnel) {
        TUNNEL_NOT_READY_HINT
    } else {
        NO_URL_HINT
    };
    Ok(CliOutcome::Print(format!(
        "Pair phone (one use, 10 minutes): enter your server address and code {}.\nCode: {}\nExpires: {expires}\n{hint}",
        current.code, current.code
    )))
}

fn render_qr(target: &str) -> Result<String, CliError> {
    let code = QrCode::new(target.as_bytes()).map_err(|error| {
        CliError::message(format!("Could not render the pairing QR code: {error}"))
    })?;
    let rendered = code.render::<Dense1x2>().build();
    // Black modules on an explicit white background stay scannable in light and dark terminals.
    Ok(format!("\x1b[30;47m{rendered}\x1b[0m"))
}

fn tunnel_url_from_disk(data_dir: &Path) -> Option<String> {
    let path = data_dir
        .join("push")
        .join("opentunnel")
        .join("default")
        .join("tunnel.json");
    let raw = fs::read_to_string(path).ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    let object = parsed.as_object()?;
    let url = object
        .get("url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty());
    if let Some(url) = url {
        return Some(url.trim_end_matches('/').to_owned());
    }
    let hostname = object
        .get("hostname")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())?;
    Some(format!("https://{hostname}"))
}

fn remote_access_enabled(data_dir: &Path, open_tunnel: bool) -> bool {
    let path = data_dir.join("push").join("remote-access.json");
    let saved = match fs::read_to_string(&path) {
        Ok(text) => match serde_json::from_str::<Value>(&text) {
            Ok(Value::Object(map)) => map,
            _ => return false,
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Default::default(),
        Err(_) => return false,
    };
    match saved.get("enabled") {
        Some(value) => value.as_bool().unwrap_or(false),
        None => open_tunnel,
    }
}
