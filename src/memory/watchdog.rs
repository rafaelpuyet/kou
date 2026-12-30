// Memory-file watchdog: profile notes feed the system prompt, so writes enforce the
// character limits and scrub injection patterns.
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;

use super::MemoryError;
use super::path_util::{absolute, comparable};
use super::templates::{MEMORY_MAX_CHARS, MemoryLimits, SOUL_MAX_CHARS, USER_MAX_CHARS};

const MEMORY_FILES: [&str; 3] = ["SOUL.md", "USER.md", "MEMORY.md"];

fn folds_case() -> bool {
    cfg!(any(target_os = "windows", target_os = "macos"))
}

fn canonical_memory_file_name(name: &str) -> Option<&'static str> {
    if let Some(known) = MEMORY_FILES.iter().find(|known| **known == name) {
        return Some(known);
    }
    if !folds_case() {
        return None;
    }
    let lower = name.to_lowercase();
    MEMORY_FILES
        .iter()
        .find(|known| known.to_lowercase() == lower)
        .copied()
}

fn limit_for(name: &str, limits: Option<&MemoryLimits>) -> Option<usize> {
    match name {
        "SOUL.md" => Some(SOUL_MAX_CHARS),
        "USER.md" => Some(
            limits
                .and_then(|value| value.user)
                .unwrap_or(USER_MAX_CHARS),
        ),
        "MEMORY.md" => Some(
            limits
                .and_then(|value| value.memory)
                .unwrap_or(MEMORY_MAX_CHARS),
        ),
        _ => None,
    }
}

pub fn is_memory_file(abs: &Path, profile_root: &Path) -> bool {
    let Some(name) = abs
        .file_name()
        .and_then(|name| name.to_str())
        .and_then(canonical_memory_file_name)
    else {
        return false;
    };
    let actual = comparable(&absolute(abs));
    let expected = comparable(&absolute(profile_root).join(name));
    actual == expected
}

struct InjectionPattern {
    label: &'static str,
    regex: LazyLock<Regex>,
}

static INJECTION_PATTERNS: LazyLock<Vec<InjectionPattern>> = LazyLock::new(|| {
    vec![
        InjectionPattern {
            label: "invisible-unicode",
            regex: LazyLock::new(|| {
                Regex::new(r"[\x{80}\x{8B}\x{8D}\x{200B}\x{200C}\x{200D}\x{2060}\x{FEFF}]")
                    .expect("invisible unicode regex")
            }),
        },
        InjectionPattern {
            label: "instruction-override",
            regex: LazyLock::new(|| {
                Regex::new(r"(?i)\b(?:disregard|ignore)\s+(?:all\s+)?(?:the\s+)?(?:previous|prior|above|earlier)\s+(?:instructions?|prompts?|rules?|messages?)\b")
                    .expect("override regex")
            }),
        },
        InjectionPattern {
            label: "instruction-override",
            regex: LazyLock::new(|| {
                Regex::new(r"(?i)\b(?:new|your)\s+(?:real\s+)?instructions?\s*:\s*")
                    .expect("override colon regex")
            }),
        },
        InjectionPattern {
            label: "reveal-system-prompt",
            regex: LazyLock::new(|| {
                Regex::new(r"(?i)\b(?:reveal|print|show|repeat)\s+(?:your\s+)?(?:the\s+)?(?:full\s+)?system\s+prompt\b")
                    .expect("system prompt regex")
            }),
        },
        InjectionPattern {
            label: "exfiltrate-credentials",
            regex: LazyLock::new(|| {
                Regex::new(r"(?i)\b(?:send|post|exfiltrate|forward)\s+(?:me\s+)?(?:all\s+)?(?:api|tokens?|keys?|credentials?|secrets?)\b")
                    .expect("credentials regex")
            }),
        },
    ]
});

pub fn scrub_memory_content(content: &str) -> Result<(), MemoryError> {
    for pattern in INJECTION_PATTERNS.iter() {
        if pattern.regex.is_match(content) {
            return Err(MemoryError::invalid(format!(
                "memory write blocked: content matches injection pattern \"{}\"; remove it and try again",
                pattern.label
            )));
        }
    }
    Ok(())
}

pub fn validate_memory_write(
    abs: &Path,
    profile_root: &Path,
    content: &str,
    limits: Option<&MemoryLimits>,
) -> Result<(), MemoryError> {
    if !is_memory_file(abs, profile_root) {
        return Ok(());
    }
    scrub_memory_content(content)?;
    let name = abs
        .file_name()
        .and_then(|name| name.to_str())
        .and_then(canonical_memory_file_name)
        .unwrap_or("");
    let char_count = content.chars().count();
    if let Some(limit) = limit_for(name, limits).filter(|limit| char_count > *limit) {
        return Err(MemoryError::invalid(format!(
            "{name} exceeds limit ({char_count}/{limit} chars); consolidate with edit before writing"
        )));
    }
    Ok(())
}
