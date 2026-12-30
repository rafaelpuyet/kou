use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use sha2::{Digest, Sha256};

use super::SkillError;
use super::name::is_valid_skill_name;
use crate::atomic::write_atomic;
use crate::memory::path_util::{absolute, comparable, read_lossy};

pub const PRODUCT_MANIFEST: &str = ".product.json";

static COPY_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProductSyncResult {
    pub added: Vec<String>,
    pub refreshed: Vec<String>,
    pub edited: Vec<String>,
    pub deleted: Vec<String>,
    pub unchanged: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProductRestoreResult {
    pub name: String,
    pub path: PathBuf,
}

fn manifest_path(primary_dir: &Path) -> PathBuf {
    absolute(primary_dir).join(PRODUCT_MANIFEST)
}

pub fn read_product_manifest(primary_dir: &Path) -> BTreeMap<String, String> {
    let Ok(raw) = read_lossy(&manifest_path(primary_dir)) else {
        return BTreeMap::new();
    };
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return BTreeMap::new();
    };
    let Some(object) = parsed.as_object() else {
        return BTreeMap::new();
    };
    let mut out = BTreeMap::new();
    for (name, value) in object {
        if let Some(value) = value.as_str()
            && is_valid_skill_name(name)
        {
            out.insert(name.clone(), value.to_owned());
        }
    }
    out
}

fn write_product_manifest(
    primary_dir: &Path,
    manifest: &BTreeMap<String, String>,
) -> Result<(), SkillError> {
    let root = absolute(primary_dir);
    fs::create_dir_all(&root)?;
    let json = serde_json::to_string_pretty(manifest)
        .map_err(|error| SkillError::Message(error.to_string()))?;
    write_atomic(&manifest_path(&root), &json)?;
    Ok(())
}

fn walk_files(root: &Path, relative: &str) -> Vec<String> {
    let dir = if relative.is_empty() {
        root.to_path_buf()
    } else {
        root.join(relative)
    };
    let Ok(entries) = fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let file_name = entry.file_name().to_string_lossy().into_owned();
        let next = if relative.is_empty() {
            file_name
        } else {
            format!("{relative}/{file_name}")
        };
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_dir() {
            out.extend(walk_files(root, &next));
        } else if kind.is_file() {
            out.push(next);
        }
    }
    out
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

/// Hashes the whole skill tree so a local edit blocks product refreshes.
pub fn fingerprint_skill(dir: &Path) -> Result<String, SkillError> {
    let root = absolute(dir);
    let mut files = walk_files(&root, "");
    files.sort();
    let mut hash = Sha256::new();
    for file in files {
        hash.update(file.as_bytes());
        hash.update([0u8]);
        let mut path = root.clone();
        for part in file.split('/') {
            path.push(part);
        }
        let bytes = fs::read(&path)?;
        hash.update(&bytes);
        hash.update([0u8]);
    }
    Ok(hex(&hash.finalize()))
}

fn product_skill_names(product_dir: &Path) -> Vec<String> {
    let root = absolute(product_dir);
    let Ok(entries) = fs::read_dir(&root) else {
        return Vec::new();
    };
    let mut names = Vec::new();
    for entry in entries.flatten() {
        if !entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if !is_valid_skill_name(&name) {
            continue;
        }
        if root.join(&name).join("SKILL.md").is_file() {
            names.push(name);
        }
    }
    names
}

fn unique_suffix() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let sequence = COPY_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{nanos}-{sequence}")
}

fn copy_dir(source: &Path, target: &Path) -> std::io::Result<()> {
    fs::create_dir_all(target)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let dest = target.join(entry.file_name());
        if kind.is_dir() {
            copy_dir(&entry.path(), &dest)?;
        } else if kind.is_file() {
            fs::copy(entry.path(), dest)?;
        }
    }
    Ok(())
}

fn copy_skill_dir(source: &Path, target: &Path) -> Result<(), SkillError> {
    let parent = target
        .parent()
        .ok_or_else(|| SkillError::Message("skill target has no parent".to_owned()))?;
    fs::create_dir_all(parent)?;
    let name = target
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let suffix = unique_suffix();
    let staged = parent.join(format!(".{name}.tmp-{suffix}"));
    let backup = parent.join(format!(".{name}.bak-{suffix}"));
    let had_target = target.join("SKILL.md").is_file();

    let result = (|| -> Result<(), SkillError> {
        copy_dir(source, &staged)?;
        if had_target {
            fs::rename(target, &backup)?;
        }
        if let Err(error) = fs::rename(&staged, target) {
            if had_target {
                let _ = fs::rename(&backup, target);
            }
            return Err(error.into());
        }
        if had_target {
            let _ = fs::remove_dir_all(&backup);
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&staged);
    }
    result
}

fn product_pair(skills_path: &[PathBuf]) -> Option<(PathBuf, PathBuf)> {
    let primary = skills_path.first()?.clone();
    let product = skills_path.get(1)?.clone();
    if comparable(&primary) == comparable(&product) {
        return None;
    }
    Some((primary, product))
}

pub fn sync_product_skills(skills_path: &[PathBuf]) -> Result<ProductSyncResult, SkillError> {
    let mut result = ProductSyncResult::default();
    let Some((primary_dir, product_dir)) = product_pair(skills_path) else {
        return Ok(result);
    };
    let primary = absolute(&primary_dir);
    let product = absolute(&product_dir);
    let mut manifest = read_product_manifest(&primary);
    let mut dirty = false;
    let mut names = product_skill_names(&product);
    names.sort();
    for name in names {
        let source = product.join(&name);
        let target = primary.join(&name);
        let source_hash = fingerprint_skill(&source)?;
        let Some(expected) = manifest.get(&name).cloned() else {
            if target.join("SKILL.md").is_file() {
                result.edited.push(name);
            } else {
                copy_skill_dir(&source, &target)?;
                manifest.insert(name.clone(), source_hash);
                dirty = true;
                result.added.push(name);
            }
            continue;
        };
        if !target.join("SKILL.md").is_file() {
            result.deleted.push(name);
            continue;
        }
        if fingerprint_skill(&target)? != expected {
            result.edited.push(name);
            continue;
        }
        if source_hash != expected {
            copy_skill_dir(&source, &target)?;
            manifest.insert(name.clone(), source_hash);
            dirty = true;
            result.refreshed.push(name);
            continue;
        }
        result.unchanged.push(name);
    }
    if dirty {
        write_product_manifest(&primary, &manifest)?;
    }
    Ok(result)
}

pub fn restore_product_skill(
    skills_path: &[PathBuf],
    name: &str,
) -> Result<Option<ProductRestoreResult>, SkillError> {
    let Some((primary_dir, product_dir)) = product_pair(skills_path) else {
        return Ok(None);
    };
    if !is_valid_skill_name(name) {
        return Ok(None);
    }
    let primary = absolute(&primary_dir);
    let product = absolute(&product_dir);
    let source = product.join(name);
    if !source.join("SKILL.md").is_file() {
        return Ok(None);
    }
    let target = primary.join(name);
    copy_skill_dir(&source, &target)?;
    let mut manifest = read_product_manifest(&primary);
    manifest.insert(name.to_owned(), fingerprint_skill(&source)?);
    write_product_manifest(&primary, &manifest)?;
    Ok(Some(ProductRestoreResult {
        name: name.to_owned(),
        path: target.join("SKILL.md"),
    }))
}
