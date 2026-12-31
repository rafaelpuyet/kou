use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use super::SkillError;
use super::index::validate_skill;
use super::name::{assert_skill_name, is_valid_skill_name};
use crate::atomic::write_atomic;
use crate::memory::path_util::{absolute, comparable, contains_path, read_lossy};

const BACKUP_DIR: &str = ".backups";

static BACKUP_COUNTER: AtomicU64 = AtomicU64::new(0);

#[cfg(windows)]
fn fold(text: &str) -> String {
    text.to_lowercase()
}

#[cfg(not(windows))]
fn fold(text: &str) -> String {
    text.to_owned()
}

fn relative_parts(root: &Path, target: &Path) -> Option<Vec<String>> {
    let root_parts: Vec<String> = root
        .components()
        .map(|part| part.as_os_str().to_string_lossy().into_owned())
        .collect();
    let target_parts: Vec<String> = target
        .components()
        .map(|part| part.as_os_str().to_string_lossy().into_owned())
        .collect();
    if target_parts.len() <= root_parts.len() {
        return None;
    }
    for (root_part, target_part) in root_parts.iter().zip(&target_parts) {
        if fold(root_part) != fold(target_part) {
            return None;
        }
    }
    Some(target_parts[root_parts.len()..].to_vec())
}

pub fn skill_write_target(abs_path: &Path, skills_path: &[PathBuf]) -> Option<String> {
    let target = absolute(abs_path);
    if target.file_name().and_then(|name| name.to_str()) != Some("SKILL.md") {
        return None;
    }
    for dir in skills_path {
        let root = absolute(dir);
        let Some(parts) = relative_parts(&root, &target) else {
            continue;
        };
        if parts.len() != 2 || !is_valid_skill_name(&parts[0]) {
            continue;
        }
        return Some(parts[0].clone());
    }
    None
}

fn backup_stamp() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let sequence = BACKUP_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{nanos}-{sequence}")
}

/// Creates or updates a managed skill atomically, keeping the previous copy as a backup.
pub fn write_skill(skills_dir: &Path, name: &str, content: &str) -> Result<PathBuf, SkillError> {
    assert_skill_name(name)?;
    let validation = validate_skill(content, Some(name));
    if !validation.ok {
        return Err(SkillError::Message(validation.reason));
    }
    let root = absolute(skills_dir);
    let skill_dir = root.join(name);
    if let Ok(meta) = fs::symlink_metadata(&skill_dir)
        && (meta.file_type().is_symlink() || !meta.is_dir())
    {
        return Err(SkillError::Message(format!(
            "skill path outside root: {name}"
        )));
    }
    fs::create_dir_all(&skill_dir)?;
    let real_root = fs::canonicalize(&root)?;
    let real_skill = fs::canonicalize(&skill_dir)?;
    if comparable(&real_root) == comparable(&real_skill) || !contains_path(&real_root, &real_skill)
    {
        return Err(SkillError::Message(format!(
            "skill path outside root: {name}"
        )));
    }
    let target = skill_dir.join("SKILL.md");
    if target.is_file() {
        let previous = read_lossy(&target)?;
        let backups = root.join(BACKUP_DIR);
        fs::create_dir_all(&backups)?;
        let backup = backups.join(format!("{name}-{}.md", backup_stamp()));
        write_atomic(&backup, &previous)?;
    }
    write_atomic(&target, content)?;
    Ok(target)
}

/// Removes a managed skill directory, never following a link out of the root.
pub fn delete_skill(skills_dir: &Path, name: &str) -> Result<bool, SkillError> {
    assert_skill_name(name)?;
    let root = absolute(skills_dir);
    let target = root.join(name);
    let meta = match fs::symlink_metadata(&target) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error.into()),
    };
    if meta.file_type().is_symlink() {
        let is_dir = fs::metadata(&target)
            .map(|meta| meta.is_dir())
            .unwrap_or(false);
        if is_dir {
            fs::remove_dir(&target)?;
        } else {
            fs::remove_file(&target)?;
        }
        return Ok(true);
    }
    if !meta.is_dir() || !target.join("SKILL.md").is_file() {
        return Ok(false);
    }
    let real_root = fs::canonicalize(&root)?;
    let real_target = fs::canonicalize(&target)?;
    if comparable(&real_root) == comparable(&real_target)
        || !contains_path(&real_root, &real_target)
    {
        return Err(SkillError::Message(format!(
            "skill path outside root: {name}"
        )));
    }
    fs::remove_dir_all(&target)?;
    Ok(true)
}
