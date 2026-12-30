use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use super::archive::{ARCHIVE_DIR, original_skill_name};
use super::index::{extract_frontmatter, validate_skill};
use super::name::is_valid_skill_name;
use crate::memory::path_util::{absolute, read_lossy};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SkillState {
    Active,
    Archived,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkillCard {
    pub skill: String,
    pub state: SkillState,
    pub valid: bool,
    pub version: Option<String>,
    pub description: Option<String>,
    pub reason: Option<String>,
}

fn field_of(fields: Option<&BTreeMap<String, String>>, field: &str) -> Option<String> {
    fields
        .and_then(|map| map.get(field))
        .filter(|value| !value.is_empty())
        .cloned()
}

fn card_for(root: &Path, dir_name: &str, skill: &str, state: SkillState) -> SkillCard {
    let dest = root.join(dir_name).join("SKILL.md");
    let content = if dest.is_file() {
        read_lossy(&dest).ok()
    } else {
        None
    };
    let validation = content
        .as_deref()
        .map(|text| validate_skill(text, Some(skill)));
    let fields = content
        .as_deref()
        .map(|text| text.strip_prefix('\u{FEFF}').unwrap_or(text))
        .and_then(extract_frontmatter)
        .map(|fm| fm.fields);
    SkillCard {
        skill: skill.to_owned(),
        state,
        valid: validation.is_some_and(|result| result.ok),
        version: field_of(fields.as_ref(), "version"),
        description: field_of(fields.as_ref(), "description"),
        reason: None,
    }
}

fn list_in_dir(root: &Path) -> Vec<SkillCard> {
    let root = absolute(root);
    let mut cards: BTreeMap<String, SkillCard> = BTreeMap::new();
    if let Ok(entries) = fs::read_dir(&root) {
        let mut children: Vec<(String, bool)> = entries
            .flatten()
            .map(|entry| {
                let name = entry.file_name().to_string_lossy().into_owned();
                let is_dir = entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false);
                (name, is_dir)
            })
            .collect();
        children.sort_by(|a, b| a.0.cmp(&b.0));
        for (name, is_dir) in children {
            if name == ARCHIVE_DIR || !is_dir || !is_valid_skill_name(&name) {
                continue;
            }
            if !root.join(&name).join("SKILL.md").is_file() {
                continue;
            }
            let card = card_for(&root, &name, &name, SkillState::Active);
            cards.entry(name).or_insert(card);
        }
    }

    let base = root.join(ARCHIVE_DIR);
    if let Ok(entries) = fs::read_dir(&base) {
        let mut archived_dirs: Vec<String> = entries
            .flatten()
            .filter(|entry| entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false))
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        archived_dirs.sort();
        for dir in archived_dirs {
            let real = original_skill_name(&dir);
            if !is_valid_skill_name(real) || cards.contains_key(real) {
                continue;
            }
            let card = card_for(&base, &dir, real, SkillState::Archived);
            cards.entry(real.to_owned()).or_insert(card);
        }
    }

    cards.into_values().collect()
}

pub fn list_skills(skills_path: &[PathBuf]) -> Vec<SkillCard> {
    let mut cards: BTreeMap<String, SkillCard> = BTreeMap::new();
    for dir in skills_path {
        for card in list_in_dir(dir) {
            if !cards.contains_key(&card.skill) {
                cards.insert(card.skill.clone(), card);
            }
        }
    }
    cards.into_values().collect()
}
