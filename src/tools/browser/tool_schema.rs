use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;

use super::search::EngineId;
use super::types::{ActStep, ActVerb, Coords, DialogAction};

pub const ANSWER_RULES: &str = "Answer only from the text below. Return JSON: {\"answer\": string, \"quotes\": string[]} with 1-3 \
literal quotes copied from the text that support the answer. If the answer is absent, answer null \
and quotes []. ";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum BrowserAction {
    #[default]
    Search,
    Open,
    Read,
    Ask,
    Find,
    Act,
    Tabs,
    Shot,
    Eval,
    Handoff,
}

impl BrowserAction {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "search" => Some(Self::Search),
            "open" => Some(Self::Open),
            "read" => Some(Self::Read),
            "ask" => Some(Self::Ask),
            "find" => Some(Self::Find),
            "act" => Some(Self::Act),
            "tabs" => Some(Self::Tabs),
            "shot" => Some(Self::Shot),
            "eval" => Some(Self::Eval),
            "handoff" => Some(Self::Handoff),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Search => "search",
            Self::Open => "open",
            Self::Read => "read",
            Self::Ask => "ask",
            Self::Find => "find",
            Self::Act => "act",
            Self::Tabs => "tabs",
            Self::Shot => "shot",
            Self::Eval => "eval",
            Self::Handoff => "handoff",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum TabsOp {
    #[default]
    List,
    New,
    Switch,
    Close,
}

impl TabsOp {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "list" => Some(Self::List),
            "new" => Some(Self::New),
            "switch" => Some(Self::Switch),
            "close" => Some(Self::Close),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::List => "list",
            Self::New => "new",
            Self::Switch => "switch",
            Self::Close => "close",
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct ParsedInput {
    pub action: BrowserAction,
    pub url: Option<String>,
    pub urls: Option<Vec<String>>,
    pub query: Option<String>,
    pub count: usize,
    pub engine: Option<EngineId>,
    pub new_tab: bool,
    pub question: Option<String>,
    pub message: Option<String>,
    pub what: Option<String>,
    pub limit: usize,
    pub op: TabsOp,
    pub tab: Option<String>,
    pub verb: Option<ActVerb>,
    pub steps: Option<Vec<ActStep>>,
    pub on_error: String,
    pub ref_id: Option<String>,
    pub selector: Option<String>,
    pub value: Option<String>,
    pub at: Option<Coords>,
    pub amount: Option<i64>,
    pub path: Option<String>,
    pub dialog: Option<DialogAction>,
    pub dialog_text: Option<String>,
    pub full_page: bool,
    pub js: Option<String>,
    pub max_chars: Option<usize>,
}

pub fn parse_answer(raw: &str) -> (Option<String>, Vec<String>) {
    let trimmed = raw.trim();
    let mut cleaned = trimmed;
    if let Some(rest) = cleaned.strip_prefix("```") {
        cleaned = if rest.len() >= 4 && rest[..4].eq_ignore_ascii_case("json") {
            &rest[4..]
        } else {
            rest
        };
    }
    if let Some(rest) = cleaned.strip_suffix("```") {
        cleaned = rest;
    }
    let cleaned = cleaned.trim();
    let Ok(parsed) = serde_json::from_str::<Value>(cleaned) else {
        return (None, Vec::new());
    };
    let quotes = parsed
        .get("quotes")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let answer = parsed
        .get("answer")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|answer| !answer.is_empty())
        .map(str::to_owned);
    (answer, quotes)
}

pub fn require_url(value: Option<&str>, action: &str) -> Result<String, String> {
    match value {
        None => Err(format!("browser '{action}' requires url")),
        Some(value) if value.trim().is_empty() => Err(format!("browser '{action}' requires url")),
        Some(value) => Ok(value.to_owned()),
    }
}

fn path_key(path: &Path) -> String {
    let text = path.to_string_lossy().replace('\\', "/");
    if cfg!(windows) {
        text.to_lowercase()
    } else {
        text
    }
}

fn contains_path(root: &Path, target: &Path) -> bool {
    let root = path_key(root);
    let target = path_key(target);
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

/// Resolves an upload path against DATA_DIR and checks the readable root overrides.
pub fn upload_path(
    data_dir: &Path,
    readable_roots: Option<&[PathBuf]>,
    value: &str,
) -> Result<String, String> {
    let raw = Path::new(value);
    let joined = if raw.is_absolute() {
        raw.to_path_buf()
    } else {
        data_dir.join(raw)
    };
    let abs = std::path::absolute(&joined).unwrap_or(joined);
    let real = resolve_real(&abs).map_err(|error| error.to_string())?;
    if let Some(roots) = readable_roots {
        let inside = roots.iter().any(|root| {
            resolve_real(root)
                .map_err(|error| error.to_string())
                .map(|resolved| contains_path(&resolved, &real))
                .unwrap_or(false)
        });
        if !inside {
            return Err("path is outside the readable roots (readable)".to_owned());
        }
    }
    Ok(real.to_string_lossy().into_owned())
}

pub fn save_shot(data_dir: &Path, buffer: &[u8]) -> Result<String, String> {
    let dir = data_dir.join("scratch").join("screenshots");
    std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis())
        .unwrap_or(0);
    let path = dir.join(format!("shot-{millis}.png"));
    std::fs::write(&path, buffer).map_err(|error| error.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}
use crate::memory::path_util::resolve_real;
