//! Persisted input modalities and published context window per canonical model reference.
use std::collections::BTreeMap;
use std::path::Path;

use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};

use crate::storage::StorageError;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CapabilitySource {
    Catalog,
    Learned,
}

impl CapabilitySource {
    pub fn as_str(self) -> &'static str {
        match self {
            CapabilitySource::Catalog => "catalog",
            CapabilitySource::Learned => "learned",
        }
    }

    fn parse(value: &str) -> Self {
        match value {
            "learned" => CapabilitySource::Learned,
            _ => CapabilitySource::Catalog,
        }
    }
}

/// Input modalities a model accepts; `None` means unknown and is tried optimistically.
pub use crate::llm::provider_main::ModelCapabilities;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredCapabilities {
    pub capabilities: ModelCapabilities,
    pub source: CapabilitySource,
}

fn capabilities_from_columns(
    values: &(Option<i64>, Option<i64>, Option<i64>, Option<i64>, String),
) -> ModelCapabilities {
    ModelCapabilities {
        vision: values.0.map(|value| value == 1),
        audio: values.1.map(|value| value == 1),
        video: values.2.map(|value| value == 1),
        documents: values.3.map(|value| value == 1),
    }
}

pub fn load_model_capabilities(
    data_dir: &Path,
) -> Result<BTreeMap<String, ModelCapabilities>, StorageError> {
    let db = crate::storage::open_db(data_dir)?;
    let mut out = BTreeMap::new();
    {
        let mut statement =
            db.prepare("SELECT ref, vision, audio, video, documents FROM model_capabilities")?;
        let rows = statement.query_map([], |row| {
            let reference: String = row.get(0)?;
            Ok((
                reference,
                (
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    String::new(),
                ),
            ))
        })?;
        for row in rows {
            let (reference, columns) = row?;
            let key = reference.trim();
            if key.is_empty() {
                continue;
            }
            let caps = capabilities_from_columns(&columns);
            if !caps.is_empty() {
                out.insert(key.to_owned(), caps);
            }
        }
    }
    Ok(out)
}

/// Merges the defined modalities into the stored row; undefined fields keep their value.
pub fn save_model_capabilities(
    data_dir: &Path,
    reference: &str,
    patch: &ModelCapabilities,
    source: CapabilitySource,
) -> Result<(), StorageError> {
    let key = reference.trim();
    if key.is_empty() || patch.is_empty() {
        return Ok(());
    }
    let column = |value: Option<bool>| value.map(i64::from);
    if patch.vision.is_none()
        && patch.audio.is_none()
        && patch.video.is_none()
        && patch.documents.is_none()
    {
        return Ok(());
    }
    let db = crate::storage::open_db(data_dir)?;
    db.execute(
        "INSERT INTO model_capabilities(ref, vision, audio, video, documents, source, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?) \
         ON CONFLICT(ref) DO UPDATE SET \
         vision = COALESCE(excluded.vision, model_capabilities.vision), \
         audio = COALESCE(excluded.audio, model_capabilities.audio), \
         video = COALESCE(excluded.video, model_capabilities.video), \
         documents = COALESCE(excluded.documents, model_capabilities.documents), \
         source = excluded.source, updated_at = excluded.updated_at",
        params![
            key,
            column(patch.vision),
            column(patch.audio),
            column(patch.video),
            column(patch.documents),
            source.as_str(),
            now_iso(),
        ],
    )?;
    Ok(())
}

pub fn load_context_windows(data_dir: &Path) -> Result<BTreeMap<String, u64>, StorageError> {
    let db = crate::storage::open_db(data_dir)?;
    let mut out = BTreeMap::new();
    let mut statement = db.prepare(
        "SELECT ref, context_window FROM model_capabilities WHERE context_window IS NOT NULL",
    )?;
    let rows = statement.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
    })?;
    for row in rows {
        let (reference, tokens) = row?;
        if tokens >= 0 {
            out.insert(reference, tokens as u64);
        }
    }
    Ok(out)
}

pub fn save_context_window(
    data_dir: &Path,
    reference: &str,
    tokens: u64,
) -> Result<(), StorageError> {
    let db = crate::storage::open_db(data_dir)?;
    db.execute(
        "INSERT INTO model_capabilities(ref, context_window, updated_at) VALUES (?, ?, ?) \
         ON CONFLICT(ref) DO UPDATE SET context_window = excluded.context_window, \
         updated_at = excluded.updated_at",
        params![reference, tokens as i64, now_iso()],
    )?;
    Ok(())
}

/// Drops every stored row of a provider whose configuration changed or was removed.
pub fn forget_provider_capabilities(data_dir: &Path, provider: &str) -> Result<(), StorageError> {
    let name = provider.trim();
    if name.is_empty() {
        return Ok(());
    }
    let prefix = format!("{name}/");
    let db = crate::storage::open_db(data_dir)?;
    db.execute(
        "DELETE FROM model_capabilities WHERE substr(ref, 1, ?) = ?",
        params![prefix.chars().count() as i64, prefix],
    )?;
    Ok(())
}

/// Source stored with a capability row, used to keep learned confirmations on reload.
pub fn stored_capability_source(
    data_dir: &Path,
    reference: &str,
) -> Result<Option<CapabilitySource>, StorageError> {
    let db = crate::storage::open_db(data_dir)?;
    let row = db
        .query_row(
            "SELECT source FROM model_capabilities WHERE ref = ?",
            params![reference.trim()],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    Ok(row.map(|value| CapabilitySource::parse(&value)))
}

fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
