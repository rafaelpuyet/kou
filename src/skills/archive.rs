use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use regex::Regex;

use super::name::is_valid_skill_name;
use crate::memory::path_util::absolute;

pub const ARCHIVE_DIR: &str = ".archive";

static ARCHIVE_SUFFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"-\d{4}-\d{2}-\d{2}T.*$").expect("archive suffix regex"));
static ARCHIVE_STAMP_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\d{4}-\d{2}-\d{2}T.*$").expect("archive stamp regex"));

pub(crate) fn original_skill_name(dir_name: &str) -> &str {
    match ARCHIVE_SUFFIX_RE.find(dir_name) {
        Some(hit) => &dir_name[..hit.start()],
        None => dir_name,
    }
}

struct ArchivedEntry {
    dir: String,
    stamp: String,
}

fn archived_entries(root: &Path, name: &str) -> Vec<ArchivedEntry> {
    if !is_valid_skill_name(name) {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(root.join(ARCHIVE_DIR)) else {
        return Vec::new();
    };
    let mut found = Vec::new();
    for entry in entries.flatten() {
        if !entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
            continue;
        }
        let dir = entry.file_name().to_string_lossy().into_owned();
        let Some(rest) = dir.strip_prefix(name) else {
            continue;
        };
        let stamp = if rest.is_empty() {
            String::new()
        } else if let Some(stamp) = rest.strip_prefix('-') {
            if !ARCHIVE_STAMP_RE.is_match(stamp) {
                continue;
            }
            stamp.to_owned()
        } else {
            continue;
        };
        found.push(ArchivedEntry { dir, stamp });
    }
    found.sort_by(|a, b| b.stamp.cmp(&a.stamp));
    found
}

/// Restores the newest archived copy; a live skill is never overwritten.
pub fn restore_archived_skill(skills_dir: &Path, name: &str) -> Option<PathBuf> {
    let root = absolute(skills_dir);
    let hit = archived_entries(&root, name).into_iter().next()?;
    let dest = root.join(name);
    let target = dest.join("SKILL.md");
    if target.is_file() {
        return Some(target);
    }
    let archived = root.join(ARCHIVE_DIR).join(&hit.dir);
    if fs::create_dir_all(&root).is_err() {
        return None;
    }
    if fs::rename(&archived, &dest).is_err() {
        return if target.is_file() { Some(target) } else { None };
    }
    Some(target)
}

pub fn list_archived(skills_dir: &Path) -> Vec<String> {
    let root = absolute(skills_dir);
    let Ok(entries) = fs::read_dir(root.join(ARCHIVE_DIR)) else {
        return Vec::new();
    };
    let mut names = Vec::new();
    for entry in entries.flatten() {
        if !entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
            continue;
        }
        let dir = entry.file_name().to_string_lossy().into_owned();
        let name = original_skill_name(&dir);
        if is_valid_skill_name(name) && !names.iter().any(|known| known == name) {
            names.push(name.to_owned());
        }
    }
    names
}
