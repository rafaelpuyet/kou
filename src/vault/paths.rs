use std::path::{Path, PathBuf};

pub fn vault_file(data_dir: &Path) -> PathBuf {
    data_dir.join("vault").join("credentials.json")
}

pub fn pin_file(data_dir: &Path) -> PathBuf {
    data_dir.join("vault").join("pin.json")
}

pub fn pepper_file(data_dir: &Path) -> PathBuf {
    data_dir.join("vault").join("pepper.txt")
}

pub fn lockout_file(data_dir: &Path) -> PathBuf {
    data_dir.join("vault").join("lockout.json")
}

/// Opens only what the person lets Kou use without asking.
pub fn auto_key_file(data_dir: &Path) -> PathBuf {
    data_dir.join("vault").join("auto.key")
}

pub fn icons_file(data_dir: &Path) -> PathBuf {
    data_dir.join("vault").join("icons.json")
}

pub fn backup_file(data_dir: &Path) -> PathBuf {
    let mut path = vault_file(data_dir).into_os_string();
    path.push(".bak");
    PathBuf::from(path)
}
