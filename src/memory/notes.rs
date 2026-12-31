// Memory notes: browse, read with wikilinks, versioned write, move and delete.
use std::collections::{HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};

use crate::atomic::write_atomic;

use super::loader::{MemoryOptions, journal_dir_for, memory_dir_for, profile_dir};
use super::note_path::{StorageMode, key_path, linked_notes, storage_path as resolve_storage_path};
use super::path_util::{
    absolute, comparable, read_lossy, read_optional_lossy, relative_key, resolve_real,
};
use super::search::is_excluded_dir;
use super::templates::MemoryLimits;
use super::watchdog::{scrub_memory_content, validate_memory_write};
use super::{MemoryError, lock_fs, sha256_hex};

pub use super::note_types::{
    DeleteNote, Document, MemoryList, MoveNote, NoteBundle, Omitted, RawNote, WriteNote,
};

const MAX_DEPTH: u32 = 6;
const MAX_DOCUMENTS: usize = 30;
const MAX_FILE_CHARS: usize = 200_000;

pub struct MemoryStore {
    data_dir: PathBuf,
    memory_root: PathBuf,
    profile_root: PathBuf,
    profile_key: String,
    journal_key: String,
    limits: MemoryLimits,
}

fn read_if_present(path: &Path) -> Result<Option<String>, MemoryError> {
    Ok(read_optional_lossy(path)?)
}

impl MemoryStore {
    pub fn new(
        data_dir: &Path,
        opts: &MemoryOptions,
        limits: MemoryLimits,
    ) -> Result<Self, MemoryError> {
        let base = absolute(data_dir);
        let memory_root = memory_dir_for(data_dir, opts);
        let profile_root = profile_dir(data_dir);
        let profile_key = relative_key(&base, &profile_root);
        let journal_key = relative_key(&memory_root, &journal_dir_for(data_dir, opts));
        Ok(MemoryStore {
            data_dir: base,
            memory_root,
            profile_root,
            profile_key,
            journal_key,
            limits,
        })
    }

    fn profile_files(&self) -> [String; 2] {
        [
            format!("{}/MEMORY.md", self.profile_key),
            format!("{}/USER.md", self.profile_key),
        ]
    }

    fn is_profile_note(&self, key: &str) -> bool {
        self.profile_files().iter().any(|file| file == key)
    }

    fn storage_path(
        &self,
        input: &str,
        mode: StorageMode,
        linked: bool,
    ) -> Result<PathBuf, MemoryError> {
        resolve_storage_path(
            &self.data_dir,
            &self.memory_root,
            &self.profile_key,
            &self.journal_key,
            input,
            mode,
            linked,
        )
    }

    pub fn list(&self, path: Option<&str>) -> Result<MemoryList, MemoryError> {
        let key = key_path(path.unwrap_or(""))?;
        let dir = self.storage_path(&key, StorageMode::List, false)?;
        let mut folders = Vec::new();
        let mut notes = Vec::new();
        match fs::read_dir(&dir) {
            Ok(entries) => {
                for entry in entries {
                    let entry = entry?;
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if is_excluded_dir(&name) {
                        continue;
                    }
                    if key.is_empty()
                        && matches!(name.to_lowercase().as_str(), "journal" | "profiles")
                    {
                        continue;
                    }
                    let child = if key.is_empty() {
                        name.clone()
                    } else {
                        format!("{key}/{name}")
                    };
                    let file_type = entry.file_type()?;
                    if file_type.is_dir() {
                        folders.push(child);
                    } else if file_type.is_file() && name.to_lowercase().ends_with(".md") {
                        notes.push(child);
                    }
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        folders.sort();
        notes.sort();
        let root = key.is_empty();
        Ok(MemoryList {
            path: key,
            folders,
            notes,
            profile: if root {
                Some(self.profile_files().to_vec())
            } else {
                None
            },
            journal: if root {
                Some(self.journal_key.clone())
            } else {
                None
            },
        })
    }

    pub fn read_raw(&self, path: &str) -> Result<RawNote, MemoryError> {
        let key = key_path(path)?;
        let abs = self.storage_path(&key, StorageMode::Read, false)?;
        let content = read_lossy(&abs)?;
        let version = sha256_hex(&content);
        Ok(RawNote {
            path: key,
            content,
            version,
        })
    }

    pub fn read_note(&self, path: &str) -> Result<NoteBundle, MemoryError> {
        let key = key_path(path)?;
        let abs = self.storage_path(&key, StorageMode::Read, false)?;
        let content = read_lossy(&abs)?;
        let version = sha256_hex(&content);
        let mut documents = Vec::new();
        let mut omitted = Vec::new();
        if content.chars().count() > MAX_FILE_CHARS {
            documents.push(Document {
                path: key.clone(),
                content: content.chars().take(MAX_FILE_CHARS).collect(),
            });
            omitted.push(Omitted {
                path: key.clone(),
                reason: "character limit".to_owned(),
            });
            return Ok(NoteBundle {
                path: key,
                version,
                documents,
                omitted,
                complete: false,
            });
        }
        let mut chars = content.chars().count();
        documents.push(Document {
            path: key.clone(),
            content: content.clone(),
        });
        let mut seen = HashSet::from([abs]);
        let mut attempted = HashSet::from([key.clone()]);
        let mut pending: VecDeque<(String, u32)> = linked_notes(&content)
            .into_iter()
            .map(|link| (link, 1))
            .collect();
        while let Some((link, depth)) = pending.pop_front() {
            if attempted.contains(&link) {
                continue;
            }
            attempted.insert(link.clone());
            if attempted.len() > MAX_DOCUMENTS {
                omitted.push(Omitted {
                    path: link,
                    reason: "document limit".to_owned(),
                });
                break;
            }
            if depth > MAX_DEPTH {
                omitted.push(Omitted {
                    path: link,
                    reason: "depth limit".to_owned(),
                });
                continue;
            }
            let stored = match self.storage_path(&link, StorageMode::Read, true) {
                Ok(stored) => stored,
                Err(_) => {
                    omitted.push(Omitted {
                        path: link,
                        reason: "unavailable".to_owned(),
                    });
                    continue;
                }
            };
            if seen.contains(&stored) {
                continue;
            }
            seen.insert(stored.clone());
            let text = match read_lossy(&stored) {
                Ok(text) => text,
                Err(error) => {
                    omitted.push(Omitted {
                        path: link,
                        reason: if error.kind() == std::io::ErrorKind::NotFound {
                            "not found".to_owned()
                        } else {
                            "unavailable".to_owned()
                        },
                    });
                    continue;
                }
            };
            let text_chars = text.chars().count();
            if chars + text_chars > MAX_FILE_CHARS {
                omitted.push(Omitted {
                    path: link,
                    reason: "character limit".to_owned(),
                });
                continue;
            }
            chars += text_chars;
            for next in linked_notes(&text) {
                pending.push_back((next, depth + 1));
            }
            documents.push(Document {
                path: link,
                content: text,
            });
        }
        let complete = omitted.is_empty();
        Ok(NoteBundle {
            path: key,
            version,
            documents,
            omitted,
            complete,
        })
    }

    pub fn write(
        &self,
        path: &str,
        content: &str,
        version: Option<&str>,
    ) -> Result<WriteNote, MemoryError> {
        let key = key_path(path)?;
        let abs = self.storage_path(&key, StorageMode::Write, false)?;
        let _guard = lock_fs();
        if comparable(&abs) != comparable(&self.storage_path(&key, StorageMode::Write, false)?) {
            return Err(MemoryError::invalid("Memory path changed during the edit."));
        }
        let previous = read_if_present(&abs)?;
        let previous_version = previous.as_deref().map(sha256_hex);
        if previous_version.as_deref() != version {
            return Err(MemoryError::invalid(
                "Memory version changed. Read the current raw note before editing.",
            ));
        }
        if previous.as_deref() == Some(content) {
            return Ok(WriteNote {
                path: key,
                version: previous_version.unwrap_or_else(|| sha256_hex(content)),
                changed: false,
            });
        }
        if self.is_profile_note(&key) {
            let profile_root = resolve_real(&self.profile_root)?;
            validate_memory_write(&abs, &profile_root, content, Some(&self.limits))?;
        } else {
            scrub_memory_content(content)?;
        }
        let existing_links: HashSet<String> = linked_notes(previous.as_deref().unwrap_or(""))
            .into_iter()
            .collect();
        for link in linked_notes(content) {
            if existing_links.contains(&link) {
                continue;
            }
            let source = self.storage_path(&link, StorageMode::Read, true)?;
            let is_source = comparable(&abs) == comparable(&source)
                || fs::metadata(&source).is_ok_and(|meta| meta.is_file());
            if !is_source {
                return Err(MemoryError::invalid(format!(
                    "A new memory reference needs an existing note: {link}"
                )));
            }
        }
        if let Some(parent) = abs.parent() {
            fs::create_dir_all(parent)?;
        }
        if comparable(&abs) != comparable(&self.storage_path(&key, StorageMode::Write, false)?) {
            return Err(MemoryError::invalid("Memory path changed during the edit."));
        }
        write_atomic(&abs, content)?;
        Ok(WriteNote {
            path: key,
            version: sha256_hex(content),
            changed: true,
        })
    }

    pub fn move_note(&self, path: &str, to: &str) -> Result<MoveNote, MemoryError> {
        let from_key = key_path(path)?;
        let to_key = key_path(to)?;
        let from = self.storage_path(&from_key, StorageMode::Write, false)?;
        let target = self.storage_path(&to_key, StorageMode::Write, false)?;
        if comparable(&from) == comparable(&target) {
            return Ok(MoveNote {
                ok: true,
                path: path.to_owned(),
                moved: false,
            });
        }
        let _guard = lock_fs();
        if fs::metadata(&target).is_ok() {
            return Err(MemoryError::invalid("The destination already exists."));
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::rename(&from, &target)?;
        Ok(MoveNote {
            ok: true,
            path: to.to_owned(),
            moved: true,
        })
    }

    pub fn delete_note(
        &self,
        path: &str,
        version: Option<&str>,
    ) -> Result<DeleteNote, MemoryError> {
        let key = key_path(path)?;
        let abs = self.storage_path(&key, StorageMode::Write, false)?;
        let _guard = lock_fs();
        let Some(previous) = read_if_present(&abs)? else {
            return Err(MemoryError::invalid("Memory note not found."));
        };
        if version.is_some_and(|expected| sha256_hex(&previous) != expected) {
            return Err(MemoryError::invalid(
                "Memory version changed. Read the current raw note before deleting.",
            ));
        }
        fs::remove_file(&abs)?;
        Ok(DeleteNote {
            ok: true,
            deleted: key,
        })
    }
}
