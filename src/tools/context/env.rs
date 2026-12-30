use std::collections::{BTreeMap, BTreeSet};

pub const BLOCKED_KEYS: [&str; 3] = ["KOU_VAULT_KEY", "KOU_BROWSER_CDP", "KOU_PROVIDERS"];

const WINDOWS_BASE: [&str; 25] = [
    "PATH",
    "HOME",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "USER",
    "SHELL",
    "LANG",
    "LC_ALL",
    "TERM",
    "TMPDIR",
    "TEMP",
    "TMP",
    "DATA_DIR",
    "TZ",
    "NODE_ENV",
    "SystemRoot",
    "SystemDrive",
    "PATHEXT",
    "ComSpec",
    "APPDATA",
    "LOCALAPPDATA",
    "ProgramData",
    "ProgramFiles",
    "windir",
];

const OTHER_BASE: [&str; 11] = [
    "PATH", "HOME", "USER", "SHELL", "LANG", "LC_ALL", "TERM", "TMPDIR", "DATA_DIR", "TZ",
    "NODE_ENV",
];

fn base_names() -> Vec<&'static str> {
    let mut names: Vec<&'static str> = if cfg!(windows) {
        WINDOWS_BASE.to_vec()
    } else {
        OTHER_BASE.to_vec()
    };
    if cfg!(windows) {
        names.extend(["NUMBER_OF_PROCESSORS", "OS"]);
    }
    names
}

/// Env handed to child processes: a minimal allowlist so inherited secrets never reach the
/// child. `KOU_EXEC_ENV` opts extra names in; blocked keys are never included.
pub fn child_env_from(
    extra: &BTreeMap<String, String>,
    lookup: &dyn Fn(&str) -> Option<String>,
) -> BTreeMap<String, String> {
    let mut names: BTreeSet<String> = base_names().into_iter().map(str::to_owned).collect();
    if let Some(opt_in) = lookup("KOU_EXEC_ENV") {
        for name in opt_in.split(',') {
            let name = name.trim();
            if !name.is_empty() {
                names.insert(name.to_owned());
            }
        }
    }
    let mut out = BTreeMap::new();
    for name in names {
        if BLOCKED_KEYS.contains(&name.as_str()) {
            continue;
        }
        if let Some(value) = lookup(&name) {
            out.insert(name, value);
        }
    }
    for (key, value) in extra {
        if BLOCKED_KEYS.contains(&key.as_str()) {
            continue;
        }
        out.insert(key.clone(), value.clone());
    }
    out
}

pub fn child_env(extra: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    child_env_from(extra, &|name| std::env::var(name).ok())
}
