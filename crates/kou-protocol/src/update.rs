//! Update manifest, asset and status reported by the server and the desktop app.
use serde::{Deserialize, Serialize};

/// A downloadable release file: name inside the release, SHA-256 and size in bytes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UpdateAsset {
    pub file: String,
    pub sha256: String,
    pub size: i64,
    /// Server packages only: hash of the dependencies locked in their package-lock.json.
    #[serde(rename = "depsHash", default, skip_serializing_if = "Option::is_none")]
    pub deps_hash: Option<String>,
    /// Server packages only: minimum runtime version they run on, e.g. "22.16.0".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node: Option<String>,
}

/// Manifest published with every release as `kou-update.json`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct UpdateManifest {
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    #[serde(
        rename = "minAndroidVersionCode",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub min_android_version_code: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub desktop: Option<UpdateAsset>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server: Option<UpdateAsset>,
    /// Local-model runtime downloaded on first use of a local model.
    #[serde(
        rename = "localRuntime",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub local_runtime: Option<UpdateAsset>,
    /// Ed25519 signature (base64) over the JSON of the manifest without this field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signature: Option<String>,
}

impl UpdateManifest {
    pub fn version_is_valid(&self) -> bool {
        crate::parse_semver(&self.version).is_some()
    }

    /// The bytes a signature covers: the manifest without `signature`, serialized as written.
    pub fn signed_payload(value: &serde_json::Value) -> Option<Vec<u8>> {
        let mut object = value.as_object()?.clone();
        object.remove("signature");
        serde_json::to_vec(&serde_json::Value::Object(object)).ok()
    }
}

impl UpdateAsset {
    pub fn is_valid(&self) -> bool {
        !self.file.trim().is_empty()
            && crate::is_hex_64(&self.sha256)
            && self.size >= 0
            && self.deps_hash.as_deref().is_none_or(crate::is_hex_64)
            && self
                .node
                .as_deref()
                .is_none_or(|node| crate::parse_semver(node).is_some())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UpdateState {
    Idle,
    Downloading,
    Ready,
    Applying,
    Failed,
}

/// What the server and the desktop app report about the update state of an instance.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UpdateStatus {
    pub current: String,
    pub latest: Option<String>,
    pub available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    #[serde(rename = "canUpdate")]
    pub can_update: bool,
    pub state: UpdateState,
    /// A turn is running: the update is applied when it ends.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub busy: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(rename = "checkedAt", default, skip_serializing_if = "Option::is_none")]
    pub checked_at: Option<String>,
}

/// Semantic version comparison: negative when a < b, zero when equal, positive when a > b.
/// Pre-release and build suffixes are ignored, as the published feed does.
pub fn compare_versions(a: &str, b: &str) -> i32 {
    fn parts(value: &str) -> [u64; 3] {
        let trimmed = value.trim();
        let unsigned = trimmed.strip_prefix(['v', 'V']).unwrap_or(trimmed);
        let mut out = [0u64; 3];
        for (index, part) in unsigned.split(['.', '+', '-']).take(3).enumerate() {
            out[index] = part.parse().unwrap_or(0);
        }
        out
    }
    let left = parts(a);
    let right = parts(b);
    for index in 0..3 {
        if left[index] != right[index] {
            return if left[index] > right[index] { 1 } else { -1 };
        }
    }
    0
}
