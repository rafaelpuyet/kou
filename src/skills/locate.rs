use std::env;
use std::path::{Path, PathBuf};

use crate::memory::path_util::{absolute, comparable, resolve_from};

pub fn primary_skill_dir(dirs: &[PathBuf]) -> PathBuf {
    dirs.first().cloned().unwrap_or_default()
}

pub fn skills_dirs_for(profile_root: &Path, shared_dir: &Path) -> Vec<PathBuf> {
    let primary = profile_root.join("skills");
    if comparable(&primary) == comparable(shared_dir) {
        vec![primary]
    } else {
        vec![primary, shared_dir.to_path_buf()]
    }
}

/// Bundled skills next to the source or compiled tree, falling back to `<cwd>/skills`.
pub fn product_skills_dir(from_module: &Path, cwd: &Path) -> PathBuf {
    let start = absolute(from_module);
    let mut dir = start
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| start.clone());
    let mut module_dir = None;
    for _ in 0..4 {
        if matches!(
            dir.file_name().and_then(|name| name.to_str()),
            Some("src" | "dist")
        ) {
            if let Some(parent) = dir.parent() {
                module_dir = Some(parent.join("skills"));
            }
            break;
        }
        let Some(parent) = dir.parent().map(Path::to_path_buf) else {
            break;
        };
        if parent == dir {
            break;
        }
        dir = parent;
    }
    let cwd_dir = resolve_from(cwd, Path::new("skills"));
    if let Some(candidate) = module_dir
        && candidate.is_dir()
    {
        return candidate;
    }
    cwd_dir
}

/// Skills shipped beside the server executable, those of the source tree in a development
/// build, or `<cwd>/skills`.
pub fn default_product_skills_dir(cwd: &Path) -> PathBuf {
    let installed = env::current_exe()
        .ok()
        .and_then(|exe| Some(exe.parent()?.join("skills")));
    let source =
        cfg!(debug_assertions).then(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("skills"));
    installed
        .into_iter()
        .chain(source)
        .find(|dir| dir.is_dir())
        .unwrap_or_else(|| resolve_from(cwd, Path::new("skills")))
}
