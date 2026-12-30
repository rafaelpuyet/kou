use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::SystemTime;

use regex::Regex;

use super::SkillError;
use super::archive::restore_archived_skill;
use super::manage::{SkillState, list_skills};
use super::name::{assert_skill_name, is_valid_skill_name};
use crate::memory::path_util::{absolute, contains_path, read_lossy};

pub const MAX_SKILL_CHARS: usize = 100_000;

static SKILL_VERSION_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\d+\.\d+\.\d+(-[a-zA-Z0-9.-]+)?$").expect("version regex"));
static FRONTMATTER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?s)^---\s*\r?\n(.*?)\r?\n---\s*(?:\r?\n|$)").expect("frontmatter regex")
});
static FIELD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^([A-Za-z0-9_-]+)\s*:\s*(.*)\s*$").expect("field regex"));
static TITLE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^#\s+").expect("title regex"));

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Frontmatter {
    pub fields: BTreeMap<String, String>,
    pub rest: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkillValidation {
    pub ok: bool,
    pub reason: String,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadSkill {
    pub name: String,
    pub path: PathBuf,
    pub content: String,
    pub description: Option<String>,
    pub version: Option<String>,
    pub warnings: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkillIndexItem {
    pub name: String,
    pub description: String,
}

fn skill_file(skills_dir: &Path, name: &str, file: &str) -> Result<PathBuf, SkillError> {
    assert_skill_name(name)?;
    let root = absolute(skills_dir);
    let base = absolute(&root.join(name));
    let abs = absolute(&base.join(file));
    if !contains_path(&base, &abs) || !contains_path(&root, &abs) {
        return Err(SkillError::Message(format!(
            "skill path outside root: {name}"
        )));
    }
    Ok(abs)
}

pub fn strip_leading_titles(content: &str) -> String {
    let content = content.strip_prefix('\u{FEFF}').unwrap_or(content);
    let lines: Vec<&str> = content.split('\n').collect();
    let mut i = 0;
    while i < lines.len() && lines[i].trim().is_empty() {
        i += 1;
    }
    while i < lines.len() && TITLE_RE.is_match(lines[i].trim()) {
        i += 1;
        while i < lines.len() && lines[i].trim().is_empty() {
            i += 1;
        }
    }
    lines[i..].join("\n")
}

pub fn extract_frontmatter(normalized: &str) -> Option<Frontmatter> {
    let captures = FRONTMATTER_RE.captures(normalized)?;
    let body = captures.get(1).map(|m| m.as_str()).unwrap_or("");
    let mut fields = BTreeMap::new();
    for line in body.split('\n') {
        let Some(field) = FIELD_RE.captures(line) else {
            continue;
        };
        let key = field.get(1).map(|m| m.as_str()).unwrap_or("");
        let mut value = field
            .get(2)
            .map(|m| m.as_str())
            .unwrap_or("")
            .trim()
            .to_owned();
        let quoted = value.len() >= 2
            && ((value.starts_with('"') && value.ends_with('"'))
                || (value.starts_with('\'') && value.ends_with('\'')));
        if quoted {
            value = value[1..value.len() - 1].trim().to_owned();
        }
        if !key.is_empty() {
            fields.insert(key.to_owned(), value);
        }
    }
    let rest = normalized
        .get(captures.get(0).map(|m| m.end()).unwrap_or(0)..)
        .unwrap_or("")
        .to_owned();
    Some(Frontmatter { fields, rest })
}

pub fn validate_skill(content: &str, expected_name: Option<&str>) -> SkillValidation {
    let mut errors = Vec::new();
    let mut warnings = Vec::new();
    let length = content.encode_utf16().count();
    if length > MAX_SKILL_CHARS {
        errors.push(format!("SKILL.md too large: {length} > {MAX_SKILL_CHARS}"));
    }
    if content.trim().is_empty() {
        errors.push("empty: no content".to_owned());
    }
    let normalized = strip_leading_titles(content);
    match extract_frontmatter(&normalized) {
        None => errors.push("missing frontmatter --- with name/description".to_owned()),
        Some(fm) => {
            let name = fm.fields.get("name").map(String::as_str).unwrap_or("");
            let description = fm
                .fields
                .get("description")
                .map(String::as_str)
                .unwrap_or("");
            let version = fm.fields.get("version").map(String::as_str).unwrap_or("");
            if name.is_empty() {
                errors.push("missing frontmatter 'name'".to_owned());
            } else if !is_valid_skill_name(name) {
                errors.push(format!("invalid 'name' in frontmatter: {name}"));
            }
            if let Some(expected) = expected_name
                && !name.is_empty()
                && name != expected
            {
                errors.push(format!(
                    "frontmatter name '{name}' does not match directory '{expected}'"
                ));
            }
            if description.is_empty() {
                errors.push("missing frontmatter 'description'".to_owned());
            }
            if !version.is_empty() && !SKILL_VERSION_RE.is_match(version) {
                warnings.push(format!(
                    "frontmatter 'version' is not semver (x.y.z): {version}"
                ));
            }
        }
    }
    let ok = errors.is_empty();
    let reason = if ok {
        String::new()
    } else {
        format!(
            "invalid skill ({}): {}",
            expected_name.unwrap_or("skill"),
            errors.join("; ")
        )
    };
    SkillValidation {
        ok,
        reason,
        warnings,
    }
}

fn touch_skill(dir: &Path, name: &str) {
    let skill_dir = dir.join(name);
    let now = SystemTime::now();
    if let Ok(file) = fs::OpenOptions::new()
        .write(true)
        .open(skill_dir.join("SKILL.md"))
    {
        let _ = file.set_modified(now);
    }
    if let Ok(file) = fs::File::open(&skill_dir) {
        let _ = file.set_modified(now);
    }
}

pub fn read_skill(skills_path: &[PathBuf], name: &str) -> Result<ReadSkill, SkillError> {
    let mut last_error: Option<String> = None;
    for dir in skills_path {
        let mut abs = skill_file(dir, name, "SKILL.md")?;
        let content = match read_lossy(&abs) {
            Ok(content) => content,
            Err(error) => {
                last_error = Some(error.to_string());
                let Some(restored) = restore_archived_skill(dir, name) else {
                    continue;
                };
                abs = restored;
                match read_lossy(&abs) {
                    Ok(content) => content,
                    Err(error) => {
                        last_error = Some(error.to_string());
                        continue;
                    }
                }
            }
        };
        let validation = validate_skill(&content, Some(name));
        if !validation.ok {
            return Err(SkillError::Message(validation.reason));
        }
        let normalized = strip_leading_titles(&content);
        let fm = extract_frontmatter(&normalized);
        touch_skill(dir, name);
        return Ok(ReadSkill {
            name: name.to_owned(),
            path: abs,
            content,
            description: fm
                .as_ref()
                .and_then(|fm| fm.fields.get("description").cloned()),
            version: fm.as_ref().and_then(|fm| fm.fields.get("version").cloned()),
            warnings: if validation.warnings.is_empty() {
                None
            } else {
                Some(validation.warnings)
            },
        });
    }
    let detail = last_error.unwrap_or_else(|| "not found".to_owned());
    let dirs: Vec<String> = skills_path
        .iter()
        .map(|dir| dir.to_string_lossy().into_owned())
        .collect();
    Err(SkillError::Message(format!(
        "cannot read skill '{name}' in [{}]: {detail}",
        dirs.join(", ")
    )))
}

fn truncate_index_description(raw: &str) -> String {
    let chars: Vec<char> = raw.chars().collect();
    if chars.len() > 60 {
        let mut out: String = chars[..57].iter().collect();
        out.push_str("...");
        out
    } else {
        raw.to_owned()
    }
}

pub fn build_skills_index(items: &[SkillIndexItem]) -> String {
    if items.is_empty() {
        return String::new();
    }
    let mut lines = vec![
        "## Available skills".to_owned(),
        String::new(),
        "<available_skills>".to_owned(),
    ];
    for item in items {
        let desc = truncate_index_description(&item.description);
        if desc.is_empty() {
            lines.push(format!("- {}", item.name));
        } else {
            lines.push(format!("- {}: {}", item.name, desc));
        }
    }
    lines.push("</available_skills>".to_owned());
    lines.join("\n")
}

pub fn description_for_index(declared: Option<&str>, content: Option<&str>) -> String {
    if let Some(declared) = declared {
        let trimmed = declared.trim();
        if !trimmed.is_empty() {
            return trimmed.replace("\r\n", "\n").replace('\n', " ");
        }
    }
    let Some(content) = content else {
        return String::new();
    };
    content
        .split('\n')
        .map(str::trim)
        .find(|line| !line.is_empty() && !line.starts_with('#'))
        .unwrap_or("")
        .to_owned()
}

pub fn load_skills_index(skills_path: &[PathBuf]) -> String {
    let cards = list_skills(skills_path);
    let mut items = Vec::new();
    for card in cards {
        if card.state != SkillState::Active {
            continue;
        }
        let mut content = String::new();
        if card.description.is_none() {
            for dir in skills_path {
                let candidate = absolute(dir).join(&card.skill).join("SKILL.md");
                if let Ok(text) = read_lossy(&candidate) {
                    content = text;
                    break;
                }
            }
        }
        let description = description_for_index(
            card.description.as_deref(),
            if content.is_empty() {
                None
            } else {
                Some(content.as_str())
            },
        );
        items.push(SkillIndexItem {
            name: card.skill,
            description,
        });
    }
    build_skills_index(&items)
}
