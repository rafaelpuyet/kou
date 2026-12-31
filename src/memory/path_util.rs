use std::env;
use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};

pub(crate) fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                    out.pop();
                }
            }
            Component::Prefix(prefix) => out.push(prefix.as_os_str()),
            Component::RootDir => out.push(Component::RootDir.as_os_str()),
            Component::Normal(part) => out.push(part),
        }
    }
    out
}

pub(crate) fn absolute(path: &Path) -> PathBuf {
    if path.is_absolute() {
        normalize(path)
    } else {
        let base = env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        normalize(&base.join(path))
    }
}

pub(crate) fn resolve_from(base: &Path, path: &Path) -> PathBuf {
    if path.is_absolute() {
        normalize(path)
    } else {
        normalize(&absolute(base).join(path))
    }
}

pub(crate) fn comparable(path: &Path) -> String {
    let text = normalize(path).to_string_lossy().into_owned();
    #[cfg(windows)]
    let text = {
        let native = text.replace('/', "\\");
        native.to_lowercase()
    };
    text
}

pub(crate) fn contains_path(root: &Path, target: &Path) -> bool {
    let root = comparable(root);
    let target = comparable(target);
    if target == root {
        return true;
    }
    let mut prefix = root;
    if !prefix.ends_with(std::path::MAIN_SEPARATOR) {
        prefix.push(std::path::MAIN_SEPARATOR);
    }
    target.starts_with(&prefix)
}

pub(crate) fn relative_key(base: &Path, target: &Path) -> String {
    let base = absolute(base);
    let target = absolute(target);
    let relative = target.strip_prefix(&base).unwrap_or(&target);
    relative.to_string_lossy().replace('\\', "/")
}

#[cfg(windows)]
fn strip_verbatim(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = text.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        path
    }
}

#[cfg(not(windows))]
fn strip_verbatim(path: PathBuf) -> PathBuf {
    path
}

pub(crate) fn resolve_real(path: &Path) -> io::Result<PathBuf> {
    let start = if path.is_absolute() {
        normalize(path)
    } else {
        let base = env::current_dir()?;
        normalize(&base.join(path))
    };
    let mut current = start;
    let mut missing = Vec::new();
    loop {
        match fs::canonicalize(&current) {
            Ok(real) => {
                let mut out = strip_verbatim(real);
                for part in missing.iter().rev() {
                    out.push(part);
                }
                return Ok(out);
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                if fs::symlink_metadata(&current).is_ok() {
                    return Err(error);
                }
                let Some(name) = current.file_name().map(|name| name.to_os_string()) else {
                    return Err(error);
                };
                missing.push(name);
                if !current.pop() {
                    return Err(error);
                }
            }
            Err(error) => return Err(error),
        }
    }
}

pub(crate) fn read_lossy(path: &Path) -> io::Result<String> {
    let bytes = fs::read(path)?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

pub(crate) fn read_optional_lossy(path: &Path) -> io::Result<Option<String>> {
    match read_lossy(path) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}
