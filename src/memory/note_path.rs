use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use regex::Regex;

use super::MemoryError;
use super::path_util::{comparable, contains_path, resolve_real};
use super::search::is_excluded_dir;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StorageMode {
    List,
    Read,
    Write,
}

static WIKILINK_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\[\[([^\]#|\n]+)(?:[#|][^\]\n]*)?\]\]").expect("wikilink regex"));

pub(crate) fn key_path(path: &str) -> Result<String, MemoryError> {
    let key = path.replace('\\', "/");
    if key.is_empty() {
        return Ok(key);
    }
    let invalid_chars = key.contains(':') || key.chars().any(|c| ('\0'..='\u{1f}').contains(&c));
    let invalid_segment = key.split('/').any(|part| {
        part.is_empty() || part.ends_with('.') || part.ends_with(' ') || is_excluded_dir(part)
    });
    if invalid_chars || invalid_segment {
        return Err(MemoryError::invalid(
            "Use a path inside memory, as returned by the memory tool.",
        ));
    }
    Ok(key)
}

pub(crate) fn linked_notes(content: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut notes = Vec::new();
    for capture in WIKILINK_RE.captures_iter(content) {
        let name = capture[1].trim();
        if name.is_empty() {
            continue;
        }
        let note = if name.to_lowercase().ends_with(".md") {
            name.to_owned()
        } else {
            format!("{name}.md")
        };
        if seen.insert(note.clone()) {
            notes.push(note);
        }
    }
    notes
}

fn outside_note_storage(
    target: &Path,
    data_root: &Path,
    profile_root: &Path,
    memory_root: &Path,
) -> bool {
    if contains_path(&data_root.join("manual"), target)
        || contains_path(&profile_root.join("skills"), target)
    {
        return true;
    }
    let dedicated_profile_folder = contains_path(profile_root, memory_root)
        && comparable(profile_root) != comparable(memory_root);
    !dedicated_profile_folder && contains_path(&data_root.join("profiles"), target)
}

pub(crate) fn storage_path(
    data_dir: &Path,
    memory_root_path: &Path,
    profile_key: &str,
    journal_key: &str,
    input: &str,
    mode: StorageMode,
    linked: bool,
) -> Result<PathBuf, MemoryError> {
    let key = key_path(input)?;
    if mode != StorageMode::List && (key.is_empty() || !key.to_lowercase().ends_with(".md")) {
        return Err(MemoryError::invalid(
            "A memory note path must end with .md.",
        ));
    }
    let profile_files = [
        format!("{profile_key}/MEMORY.md"),
        format!("{profile_key}/USER.md"),
    ];
    let is_profile_note = profile_files.iter().any(|file| file == &key);
    let data_root = resolve_real(data_dir)?;
    let memory_root = resolve_real(memory_root_path)?;
    let profile_root = data_root.join(profile_key);
    let area = key.split('/').next().unwrap_or("").to_lowercase();
    let mut target = memory_root.join(&key);
    if area == "journal" {
        let own_journal = key == journal_key || key.starts_with(&format!("{journal_key}/"));
        if linked || mode == StorageMode::Write || !own_journal {
            return Err(MemoryError::invalid(
                "The system journal is read-only and belongs to the current profile.",
            ));
        }
    } else if is_profile_note && !linked && mode != StorageMode::List {
        target = data_root.join(&key);
    } else if area == "profiles"
        || outside_note_storage(&target, &data_root, &profile_root, &memory_root)
    {
        return Err(MemoryError::invalid(
            "Path is outside the memory notes for the current profile.",
        ));
    }
    let real = resolve_real(&target)?;
    if comparable(&target) != comparable(&real) {
        return Err(MemoryError::invalid("Memory path was redirected."));
    }
    if mode == StorageMode::Write {
        let root = if is_profile_note {
            resolve_real(&profile_root)?
        } else {
            memory_root
        };
        if !contains_path(&root, &real) {
            return Err(MemoryError::invalid(format!(
                "path is outside the writable roots ({})",
                real.display()
            )));
        }
    }
    Ok(real)
}
