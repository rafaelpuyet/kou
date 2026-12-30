use std::fs::{self, File};
use std::io;
use std::path::Path;

use super::UpdateError;

fn incomplete() -> UpdateError {
    UpdateError::new("The update package is incomplete.")
}

fn unsafe_paths() -> UpdateError {
    UpdateError::new("The update package contains unsafe paths.")
}

fn could_not_extract() -> UpdateError {
    UpdateError::new("The update package could not be extracted.")
}

/// Extracts a release package: `.zip` archives as zip, anything else as tar.gz.
pub fn extract_archive(archive: &Path, dest: &Path) -> Result<(), UpdateError> {
    let name = archive
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    fs::create_dir_all(dest).map_err(|_| could_not_extract())?;
    if name.ends_with(".zip") {
        extract_zip(archive, dest)
    } else {
        extract_tar_gz(archive, dest)
    }
}

fn is_safe_archive_path(name: &str) -> bool {
    if name.is_empty() || name.starts_with('/') || name.starts_with('\\') {
        return false;
    }
    let bytes = name.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return false;
    }
    !name.split(['/', '\\']).any(|part| part == "..")
}

fn extract_tar_gz(archive: &Path, dest: &Path) -> Result<(), UpdateError> {
    let file = File::open(archive).map_err(|_| could_not_extract())?;
    let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(file));
    let entries = tar.entries().map_err(|_| could_not_extract())?;
    for entry in entries {
        let mut entry = entry.map_err(|_| could_not_extract())?;
        let path = entry.path().map_err(|_| could_not_extract())?.into_owned();
        let name = path.to_string_lossy();
        if !is_safe_archive_path(&name) {
            return Err(unsafe_paths());
        }
        if matches!(
            entry.header().entry_type(),
            tar::EntryType::Link | tar::EntryType::Symlink
        ) {
            return Err(unsafe_paths());
        }
        entry
            .unpack_in(dest)
            .map_err(|_| could_not_extract())?
            .then_some(())
            .ok_or_else(unsafe_paths)?;
    }
    Ok(())
}

fn extract_zip(archive: &Path, dest: &Path) -> Result<(), UpdateError> {
    let file = File::open(archive).map_err(|_| could_not_extract())?;
    let mut zip = zip::ZipArchive::new(file).map_err(|_| could_not_extract())?;
    for index in 0..zip.len() {
        let mut entry = zip.by_index(index).map_err(|_| could_not_extract())?;
        if !is_safe_archive_path(entry.name()) {
            return Err(unsafe_paths());
        }
        if entry
            .unix_mode()
            .is_some_and(|mode| mode & 0o170000 == 0o120000)
        {
            return Err(unsafe_paths());
        }
        let Some(enclosed) = entry.enclosed_name() else {
            return Err(unsafe_paths());
        };
        let target = dest.join(enclosed);
        if entry.is_dir() {
            fs::create_dir_all(&target).map_err(|_| could_not_extract())?;
            continue;
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|_| could_not_extract())?;
        }
        let mut out = File::create(&target).map_err(|_| could_not_extract())?;
        io::copy(&mut entry, &mut out).map_err(|_| could_not_extract())?;
    }
    Ok(())
}

pub fn verify_payload(dir: &Path) -> Result<(), UpdateError> {
    for relative in [
        "src/index.ts",
        "packages/protocol/dist/index.js",
        "package.json",
    ] {
        if !dir.join(relative).is_file() {
            return Err(incomplete());
        }
    }
    Ok(())
}

pub(crate) fn copy_dir_recursive(source: &Path, destination: &Path) -> io::Result<()> {
    fs::create_dir_all(destination)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let target = destination.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir_recursive(&entry.path(), &target)?;
        } else {
            fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}
