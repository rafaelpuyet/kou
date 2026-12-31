use serde::{Deserialize, Serialize};

pub const DEFAULT_TIMEOUT_MS: u64 = 30_000;
/// Navigation floors: a cold daemon/Chromium launch exceeds the generic 30s.
pub const OPEN_TIMEOUT_MS: u64 = 60_000;
pub const FIRST_OPEN_TIMEOUT_MS: u64 = 120_000;
pub const MAX_EXTRACT_CHARS: usize = 15_000;
/// Tabs alive at once: every run owns one, and the least recently used goes first.
pub const MAX_PAGES: usize = 10;
/// A tab nobody touched for this long closes and goes dormant, keeping its URL.
pub const IDLE_PAGE_MS: i64 = 30 * 60_000;
/// How long a dormant tab's URL is kept for its next use.
pub const DORMANT_PAGE_MS: i64 = 24 * 60 * 60_000;
pub const SWEEP_MS: u64 = 10 * 60_000;
/// Each chat, subagent or routine run keeps its own tab.
pub fn browser_run_key() -> String {
    crate::tools::current_run_scope()
        .and_then(|scope| scope.session_id)
        .unwrap_or_else(|| MAIN_RUN.to_owned())
}

pub const MAIN_RUN: &str = "main";
pub const MAX_ACT_STEPS: usize = 12;
pub const MAX_REFS: usize = 60;

/// A ref belongs to one `find`; it is a selector plus the frame it came from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RefTarget {
    pub selector: String,
    pub frame_index: usize,
    pub label: String,
    pub protected: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Coords {
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ActVerb {
    #[default]
    Click,
    Fill,
    Select,
    Upload,
    Press,
    Scroll,
    Back,
    Hover,
}

impl ActVerb {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "click" => Some(Self::Click),
            "fill" => Some(Self::Fill),
            "select" => Some(Self::Select),
            "upload" => Some(Self::Upload),
            "press" => Some(Self::Press),
            "scroll" => Some(Self::Scroll),
            "back" => Some(Self::Back),
            "hover" => Some(Self::Hover),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Click => "click",
            Self::Fill => "fill",
            Self::Select => "select",
            Self::Upload => "upload",
            Self::Press => "press",
            Self::Scroll => "scroll",
            Self::Back => "back",
            Self::Hover => "hover",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DialogAction {
    Accept,
    Dismiss,
}

impl DialogAction {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "accept" => Some(Self::Accept),
            "dismiss" => Some(Self::Dismiss),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Accept => "accept",
            Self::Dismiss => "dismiss",
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct ActStep {
    pub verb: ActVerb,
    pub ref_id: Option<String>,
    pub selector: Option<String>,
    pub value: Option<String>,
    pub at: Option<Coords>,
    pub amount: Option<i64>,
    pub dialog: Option<DialogAction>,
    pub dialog_text: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DialogResult {
    #[serde(rename = "type")]
    pub dialog_type: String,
    pub message: String,
    pub accepted: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ActStepResult {
    #[serde(rename = "do")]
    pub verb: ActVerb,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub protected: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dialog: Option<DialogResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl ActStepResult {
    pub fn done(verb: ActVerb) -> Self {
        ActStepResult {
            verb,
            ok: true,
            value: None,
            protected: None,
            dialog: None,
            error: None,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct FoundRef {
    #[serde(rename = "ref")]
    pub id: String,
    #[serde(default)]
    pub tag: String,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(default)]
    pub selector: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub frame: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hidden: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub protected: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checked: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct FindResult {
    pub url: String,
    pub title: String,
    pub refs: Vec<FoundRef>,
    pub truncated: bool,
}
