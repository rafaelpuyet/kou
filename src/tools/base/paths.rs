use std::path::{Path, PathBuf};

use regex::{Regex, RegexBuilder};

#[cfg(windows)]
use std::path::Component;

/// Resolves a tool path against the workspace, handling rooted Windows paths without a drive.
pub fn resolve_input(workspace: &Path, input: &str) -> PathBuf {
    let joined = path_from(workspace, input);
    std::path::absolute(&joined).unwrap_or(joined)
}

fn path_from(cwd: &Path, input: &str) -> PathBuf {
    #[cfg(windows)]
    {
        let bytes = input.as_bytes();
        let rooted_without_drive = matches!(bytes.first(), Some(b'/' | b'\\'))
            && !matches!(bytes.get(1), Some(b'/' | b'\\'));
        if rooted_without_drive {
            let prefix = cwd.components().find_map(|part| match part {
                Component::Prefix(prefix) => {
                    Some(prefix.as_os_str().to_string_lossy().into_owned())
                }
                _ => None,
            });
            if let Some(prefix) = prefix {
                return PathBuf::from(format!("{prefix}\\{}", &input[1..]));
            }
        }
    }
    let path = Path::new(input);
    if path.is_absolute() {
        return path.to_path_buf();
    }
    cwd.join(path)
}

/// Resolves symlinks on the existing prefix and keeps the missing tail.
pub(crate) fn resolve_real(path: &Path) -> Result<PathBuf, String> {
    crate::memory::path_util::resolve_real(path).map_err(|error| error.to_string())
}

fn canonical_string(path: &Path) -> String {
    let text = display_path(path).replace('\\', "/");
    #[cfg(windows)]
    {
        text.to_lowercase()
    }
    #[cfg(not(windows))]
    {
        text
    }
}

pub(crate) fn contains_path(root: &Path, target: &Path) -> bool {
    let root = canonical_string(root);
    let target = canonical_string(target);
    if target == root {
        return true;
    }
    let prefix = if root.ends_with('/') {
        root
    } else {
        format!("{root}/")
    };
    target.starts_with(&prefix)
}

pub(crate) fn display_path(path: &Path) -> String {
    split_off_extended_prefix(path)
}

fn split_off_extended_prefix(path: &Path) -> String {
    let text = path.to_string_lossy();
    text.strip_prefix(r"\\?\").unwrap_or(&text).to_owned()
}

pub(crate) fn assert_within_roots(
    path: &Path,
    roots: Option<&[PathBuf]>,
    kind: &str,
) -> Result<PathBuf, String> {
    let real = resolve_real(path)?;
    if let Some(roots) = roots {
        let inside = roots.iter().any(|root| {
            resolve_real(root)
                .map(|resolved| contains_path(&resolved, &real))
                .unwrap_or(false)
        });
        if !inside {
            return Err(format!(
                "path is outside the {kind} roots ({})",
                display_path(&real)
            ));
        }
    }
    Ok(real)
}

/// Gitignore-style glob: `**/` spans zero or more directories, `*` and `?` stay in a segment.
pub fn glob_to_regex(glob: &str) -> Result<Regex, regex::Error> {
    let chars: Vec<char> = glob.chars().collect();
    let mut pattern = String::from("^");
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '*' {
            if chars.get(i + 1) == Some(&'*') {
                i += 1;
                if chars.get(i + 1) == Some(&'/') {
                    pattern.push_str("(?:.*/)?");
                    i += 1;
                } else {
                    pattern.push_str(".*");
                }
            } else {
                pattern.push_str("[^/]*");
            }
        } else if ch == '?' {
            pattern.push_str("[^/]");
        } else if "\\^$.|+()[]{}".contains(ch) {
            pattern.push('\\');
            pattern.push(ch);
        } else {
            pattern.push(ch);
        }
        i += 1;
    }
    pattern.push('$');
    RegexBuilder::new(&pattern).build()
}
