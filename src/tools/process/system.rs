use std::sync::OnceLock;

use regex::Regex;

#[cfg(windows)]
const POWERSHELL_UTF8: &str =
    "try{[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)}catch{};";

#[cfg(windows)]
fn powershell_keeps_script(command: &str) -> bool {
    let trimmed = command.trim_start();
    if trimmed.starts_with('#') {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    if let Some(rest) = lower.strip_prefix("using")
        && rest.chars().next().is_some_and(char::is_whitespace)
    {
        return true;
    }
    if let Some(rest) = lower.strip_prefix("param")
        && rest.trim_start().starts_with('(')
    {
        return true;
    }
    lower.starts_with("[cmdletbinding")
}

pub fn system_shell(command: &str) -> (String, Vec<String>) {
    #[cfg(windows)]
    {
        let script = if powershell_keeps_script(command) {
            command.to_owned()
        } else {
            format!("{POWERSHELL_UTF8}{command}")
        };
        (
            "powershell.exe".to_owned(),
            vec![
                "-NoProfile".to_owned(),
                "-NonInteractive".to_owned(),
                "-Command".to_owned(),
                script,
            ],
        )
    }
    #[cfg(not(windows))]
    {
        ("bash".to_owned(), vec!["-c".to_owned(), command.to_owned()])
    }
}

pub fn child_env() -> Vec<(String, String)> {
    const BLOCKED: [&str; 3] = ["KOU_VAULT_KEY", "KOU_BROWSER_CDP", "KOU_PROVIDERS"];
    let base: &[&str] = if cfg!(windows) {
        &[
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
            "NUMBER_OF_PROCESSORS",
            "OS",
        ]
    } else {
        &[
            "PATH", "HOME", "USER", "SHELL", "LANG", "LC_ALL", "TERM", "TMPDIR", "DATA_DIR", "TZ",
            "NODE_ENV",
        ]
    };
    let mut names: Vec<String> = base.iter().map(|name| (*name).to_owned()).collect();
    if let Ok(extra) = std::env::var("KOU_EXEC_ENV") {
        for name in extra.split(',') {
            let name = name.trim();
            if !name.is_empty() {
                names.push(name.to_owned());
            }
        }
    }
    let mut out: Vec<(String, String)> = Vec::new();
    for name in names {
        if BLOCKED
            .iter()
            .any(|blocked| blocked.eq_ignore_ascii_case(&name))
        {
            continue;
        }
        if out.iter().any(|(existing, _)| existing == &name) {
            continue;
        }
        if let Ok(value) = std::env::var(&name) {
            out.push((name, value));
        }
    }
    out
}

pub fn strip_ansi(text: &str) -> String {
    static ANSI: OnceLock<Regex> = OnceLock::new();
    let regex = ANSI.get_or_init(|| {
        Regex::new(
            r"[\x1B\x9B][\[\]()#;?]*(?:(?:(?:[a-zA-Z0-9]*(?:;[-a-zA-Z0-9/#&.:=?%@~_]*)*)?\x07)|(?:(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-PR-TZcf-nq-uy=><~]))",
        )
        .expect("ansi regex")
    });
    regex.replace_all(text, "").into_owned()
}

pub fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub fn tail_chars(text: &str, max: usize) -> String {
    let count = text.chars().count();
    if count <= max {
        return text.to_owned();
    }
    text.chars().skip(count - max).collect()
}

/// Decodes UTF-8 chunks without breaking multibyte sequences split across reads.
#[derive(Debug, Default)]
pub struct IncrementalUtf8 {
    pending: Vec<u8>,
}

impl IncrementalUtf8 {
    pub fn push(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let mut out = String::new();
        loop {
            let (valid, error_len) = match std::str::from_utf8(&self.pending) {
                Ok(text) => {
                    out.push_str(text);
                    self.pending.clear();
                    break;
                }
                Err(error) => (error.valid_up_to(), error.error_len()),
            };
            if valid > 0
                && let Ok(text) = std::str::from_utf8(&self.pending[..valid])
            {
                out.push_str(text);
            }
            match error_len {
                Some(length) => {
                    out.push('\u{FFFD}');
                    self.pending.drain(..valid + length);
                }
                None => {
                    self.pending.drain(..valid);
                    break;
                }
            }
        }
        out
    }

    pub fn finish(&mut self) -> String {
        if self.pending.is_empty() {
            return String::new();
        }
        self.pending.clear();
        "\u{FFFD}".to_owned()
    }
}
