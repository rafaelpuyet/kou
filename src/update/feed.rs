use kou_protocol::{UpdateAsset, UpdateManifest};
use serde_json::Value;

use super::signature::verify_published_manifest;
use super::transport::{TransportError, UpdateTransport};
use super::{DEFAULT_UPDATE_FEED_URL, FEED_TIMEOUT_MS, UpdateError};

/// Which release payload an installation consumes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateTarget {
    Desktop,
    Server,
    LocalRuntime,
}

impl UpdateTarget {
    /// The asset kind a server installation applies on every platform.
    pub fn for_server() -> Self {
        Self::Server
    }
}

pub fn select_asset(manifest: &UpdateManifest, target: UpdateTarget) -> Option<&UpdateAsset> {
    match target {
        UpdateTarget::Desktop => manifest.desktop.as_ref(),
        UpdateTarget::Server => manifest.server.as_ref(),
        UpdateTarget::LocalRuntime => manifest.local_runtime.as_ref(),
    }
}

/// Release feed URL: explicit override, then KOU_UPDATE_URL, then the public release feed.
pub fn resolve_update_feed_url(override_url: Option<&str>) -> String {
    resolve_update_feed_url_with(override_url, |key| std::env::var(key).ok())
}

pub fn resolve_update_feed_url_with(
    override_url: Option<&str>,
    env: impl Fn(&str) -> Option<String>,
) -> String {
    if let Some(url) = override_url.map(str::trim).filter(|url| !url.is_empty()) {
        return url.to_owned();
    }
    let configured = env("KOU_UPDATE_URL")
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    configured.unwrap_or_else(|| DEFAULT_UPDATE_FEED_URL.to_owned())
}

fn encode_uri_component(value: &str) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'-'
            | b'_'
            | b'.'
            | b'!'
            | b'~'
            | b'*'
            | b'\''
            | b'('
            | b')' => out.push(char::from(byte)),
            other => {
                let _ = write!(out, "%{other:02X}");
            }
        }
    }
    out
}

/// Where a release asset lives, given the feed URL and the version it belongs to.
pub fn update_asset_url(feed_url: &str, version: &str, file: &str) -> String {
    let trimmed = feed_url.trim_end_matches('/');
    if let Some(index) = trimmed.find("/latest/download/") {
        return format!(
            "{}/download/v{}/{}",
            &trimmed[..index],
            version,
            encode_uri_component(file)
        );
    }
    // Assets live next to the manifest; a trailing slash marks a directory feed.
    let base = if feed_url.ends_with('/') {
        feed_url
    } else {
        trimmed
    };
    url::Url::parse(base)
        .and_then(|url| url.join(file))
        .map(|url| url.to_string())
        .unwrap_or_else(|_| format!("{}/{}", trimmed.trim_end_matches('/'), file))
}

pub fn manifest_is_valid(manifest: &UpdateManifest) -> bool {
    manifest.version_is_valid()
        && manifest
            .min_android_version_code
            .is_none_or(|code| code >= 0)
        && manifest.desktop.as_ref().is_none_or(UpdateAsset::is_valid)
        && manifest.server.as_ref().is_none_or(UpdateAsset::is_valid)
        && manifest
            .local_runtime
            .as_ref()
            .is_none_or(UpdateAsset::is_valid)
}

pub fn parse_manifest(raw: &[u8], public_key: Option<&str>) -> Result<UpdateManifest, UpdateError> {
    if serde_json::from_slice::<Value>(raw).is_err() {
        return Err(UpdateError::new(
            "The update feed returned an invalid manifest.",
        ));
    }
    let manifest = serde_json::from_slice::<UpdateManifest>(raw)
        .map_err(|_| UpdateError::new("The update feed returned an invalid manifest."))?;
    if !manifest_is_valid(&manifest) {
        return Err(UpdateError::new(
            "The update feed returned an invalid manifest.",
        ));
    }
    if !verify_published_manifest(raw, public_key) {
        return Err(UpdateError::new(
            "The update manifest signature is invalid.",
        ));
    }
    Ok(manifest)
}

pub async fn fetch_manifest(
    transport: &dyn UpdateTransport,
    feed_url: &str,
    public_key: Option<&str>,
) -> Result<UpdateManifest, UpdateError> {
    let response = transport
        .get(feed_url, "application/json", FEED_TIMEOUT_MS)
        .await
        .map_err(|error| match error {
            TransportError::Timeout => UpdateError::new("The update feed timed out."),
            TransportError::Failed(message) => UpdateError::new(message),
        })?;
    if !(200..300).contains(&response.status) {
        return Err(UpdateError::new(format!(
            "The update feed responded with status {}.",
            response.status
        )));
    }
    parse_manifest(&response.body, public_key)
}
