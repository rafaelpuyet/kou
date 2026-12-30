// Memory notes live at the root of the memory folder, the journal under `<memory>/journal/`;
// the derived index lives outside both, under `.cache/`.
use std::path::PathBuf;

use crate::memory::loader::{MemoryOptions, memory_dir_for, profile_dir};
use crate::memory::path_util::absolute;

pub fn is_excluded_dir(name: &str) -> bool {
    name.starts_with('.') || name == "node_modules"
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchPaths {
    pub memory_root: PathBuf,
    pub journal_root: PathBuf,
    pub profile_root: PathBuf,
    /// The state root, so a hit can be opened directly.
    pub profile_base: PathBuf,
    pub db_path: PathBuf,
}

pub fn search_paths_for(data_dir: &std::path::Path, opts: &MemoryOptions) -> SearchPaths {
    let memory_root = memory_dir_for(data_dir, opts);
    let index_dir = absolute(data_dir)
        .join(".cache")
        .join("memory-search")
        .join("default");
    SearchPaths {
        journal_root: memory_root.join("journal").join("default"),
        memory_root,
        profile_root: profile_dir(data_dir),
        profile_base: absolute(data_dir),
        db_path: index_dir.join("index.sqlite"),
    }
}
