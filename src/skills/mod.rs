//! Skills stored as `<root>/<name>/SKILL.md` with validated frontmatter.
mod archive;
mod curator;
mod index;
mod locate;
mod manage;
mod name;
mod product;
mod write;

pub use archive::{ARCHIVE_DIR, list_archived, restore_archived_skill};
pub use curator::{CuratorOptions, CuratorResult, prune_skills};
pub use index::{
    Frontmatter, MAX_SKILL_CHARS, ReadSkill, SkillIndexItem, SkillValidation, build_skills_index,
    description_for_index, extract_frontmatter, load_skills_index, read_skill,
    strip_leading_titles, validate_skill,
};
pub use locate::{
    default_product_skills_dir, primary_skill_dir, product_skills_dir, skills_dirs_for,
};
pub use manage::{SkillCard, SkillState, list_skills};
pub use name::{assert_skill_name, is_valid_skill_name};
pub use product::{
    PRODUCT_MANIFEST, ProductRestoreResult, ProductSyncResult, fingerprint_skill,
    read_product_manifest, restore_product_skill, sync_product_skills,
};
pub use write::{delete_skill, skill_write_target, write_skill};

#[derive(Debug, thiserror::Error)]
pub enum SkillError {
    #[error("{0}")]
    Message(String),
    #[error(transparent)]
    Io(#[from] std::io::Error),
}
