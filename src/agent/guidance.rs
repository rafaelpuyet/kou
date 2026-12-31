// Environment and memory blocks that the system prompt renders.

use std::env;
use std::path::Path;

pub const RUNTIME_ENVIRONMENT_HEADING: &str = "# kou runtime environment";
pub const RUNTIME_ENVIRONMENT_END: &str = "<!-- End kou runtime environment -->";
pub const MEMORY_BLOCK_TITLE: &str = "MEMORY (your personal notes)";
pub const USER_BLOCK_TITLE: &str = "USER PROFILE (who the user is)";

fn host_label() -> &'static str {
    if cfg!(target_os = "windows") {
        "Windows"
    } else if cfg!(target_os = "macos") {
        "macOS"
    } else {
        "Linux"
    }
}

fn os_release() -> String {
    static RELEASE: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    RELEASE
        .get_or_init(|| {
            let output = if cfg!(target_os = "windows") {
                std::process::Command::new("cmd")
                    .args(["/C", "ver"])
                    .output()
            } else {
                std::process::Command::new("uname").arg("-r").output()
            };
            let Ok(output) = output else {
                return String::new();
            };
            let text = String::from_utf8_lossy(&output.stdout);
            if cfg!(target_os = "windows") {
                let version = text
                    .split_whitespace()
                    .find(|word| {
                        let parts: Vec<&str> = word
                            .trim_matches(|c: char| !c.is_ascii_digit() && c != '.')
                            .split('.')
                            .collect();
                        parts.len() >= 3
                            && parts.iter().all(|part| {
                                !part.is_empty() && part.chars().all(|c| c.is_ascii_digit())
                            })
                    })
                    .map(|word| {
                        word.trim_matches(|c: char| !c.is_ascii_digit() && c != '.')
                            .to_owned()
                    })
                    .unwrap_or_default();
                version.split('.').take(3).collect::<Vec<_>>().join(".")
            } else {
                text.trim().to_owned()
            }
        })
        .clone()
}

fn host() -> String {
    let release = os_release();
    if release.is_empty() {
        host_label().to_owned()
    } else {
        format!("{} ({release})", host_label())
    }
}

fn home_dir() -> String {
    env::var("USERPROFILE")
        .or_else(|_| env::var("HOME"))
        .unwrap_or_default()
}

fn cwd() -> String {
    env::current_dir()
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_default()
}

fn resolved_timezone() -> String {
    let configured = crate::config::resolve_timezone("");
    if !configured.is_empty() {
        return configured;
    }
    "UTC".to_owned()
}

/// Execution-environment block for a local terminal backend (tools run on this host).
pub fn build_runtime_environment(
    scratch_dir: Option<&Path>,
    data_dir: Option<&Path>,
    skills_dirs: &[String],
) -> String {
    let mut lines = vec![
        format!("Host: {}", host()),
        format!("User home directory: {}", home_dir()),
        format!("Current working directory (code root): {}", cwd()),
        format!(
            "Timezone: {} (routine schedules and `date` use it)",
            resolved_timezone()
        ),
    ];
    if let Some(data_dir) = data_dir.filter(|path| !path.as_os_str().is_empty()) {
        lines.push(format!(
            "State root (this profile's data: sessions, routine, scratch): {}",
            data_dir.display()
        ));
    }
    if !skills_dirs.is_empty() {
        lines.push(format!(
            "Skills directories (first is writable; later ones are shared fallbacks): {}",
            skills_dirs.join(", ")
        ));
    }
    let scratch = scratch_dir
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_else(|| env::temp_dir().to_string_lossy().into_owned());
    lines.push(format!(
        "Scratch directory: {scratch} (write temporary files and probes there, never under the system temp dir)"
    ));
    lines.join("\n")
}

fn with_thousands(value: usize) -> String {
    let digits = value.to_string();
    let mut out = String::with_capacity(digits.len() + digits.len() / 3);
    for (index, ch) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index).is_multiple_of(3) {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

pub fn render_memory_block(title: &str, content: &str, used: usize, limit: usize) -> String {
    if content.trim().is_empty() {
        return String::new();
    }
    let sep = "═".repeat(46);
    let pct = if limit > 0 {
        ((used as f64 / limit as f64) * 100.0).floor().min(100.0) as usize
    } else {
        0
    };
    format!(
        "{sep}\n{title} [{pct}% - {}/{} chars]\n{sep}\n{content}",
        with_thousands(used),
        with_thousands(limit)
    )
}
