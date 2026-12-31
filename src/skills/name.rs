use std::sync::LazyLock;

use regex::Regex;

use super::SkillError;

static SKILL_NAME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z0-9][a-z0-9_-]{1,60}$").expect("skill name regex"));

pub fn is_valid_skill_name(name: &str) -> bool {
    SKILL_NAME_RE.is_match(name)
}

pub fn assert_skill_name(name: &str) -> Result<(), SkillError> {
    if is_valid_skill_name(name) {
        Ok(())
    } else {
        Err(SkillError::Message(format!("invalid skill name: {name}")))
    }
}
