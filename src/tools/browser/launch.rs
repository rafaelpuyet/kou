use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BrowserKind {
    Chrome,
    Msedge,
    Chromium,
}

impl BrowserKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Chrome => "chrome",
            Self::Msedge => "msedge",
            Self::Chromium => "chromium",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BrowserLaunchOptions {
    pub args: Vec<String>,
    pub executable_path: Option<String>,
    pub channel: Option<String>,
    /// CDP endpoint URL: connect to a running browser instead of launching one.
    pub cdp_endpoint: Option<String>,
    /// Dedicated persistent profile for the browser kou launches itself.
    pub profile_dir: PathBuf,
}

impl Default for BrowserLaunchOptions {
    fn default() -> Self {
        browser_launch_options()
    }
}

fn env_trimmed(env: &HashMap<String, String>, key: &str) -> String {
    env.get(key)
        .map(|value| value.trim().to_owned())
        .unwrap_or_default()
}

fn current_env() -> HashMap<String, String> {
    std::env::vars().collect()
}

/// Launch options from env, with Docker-friendly defaults (no sandbox).
pub fn browser_launch_options() -> BrowserLaunchOptions {
    browser_launch_options_with(&current_env(), None)
}

pub fn browser_launch_options_with(
    env: &HashMap<String, String>,
    data_dir: Option<&str>,
) -> BrowserLaunchOptions {
    let args_env = env_trimmed(env, "KOU_BROWSER_ARGS");
    let args = if args_env.is_empty() {
        vec![
            "--no-sandbox".to_owned(),
            "--disable-dev-shm-usage".to_owned(),
            "--disable-blink-features=AutomationControlled".to_owned(),
        ]
    } else {
        args_env.split_whitespace().map(str::to_owned).collect()
    };
    let executable_path = env_trimmed(env, "KOU_BROWSER_EXECUTABLE");
    let channel = env_trimmed(env, "KOU_BROWSER_CHANNEL");
    let cdp_endpoint = env_trimmed(env, "KOU_BROWSER_CDP");
    let profile_env = env_trimmed(env, "KOU_BROWSER_PROFILE_DIR");
    let root = data_dir
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            let value = env_trimmed(env, "DATA_DIR");
            (!value.is_empty()).then_some(value)
        })
        .unwrap_or_else(|| "data".to_owned());
    let profile_dir = if profile_env.is_empty() {
        PathBuf::from(root).join("browser-profile")
    } else {
        PathBuf::from(profile_env)
    };
    BrowserLaunchOptions {
        args,
        executable_path: (!executable_path.is_empty()).then_some(executable_path),
        channel: (!channel.is_empty()).then_some(channel),
        cdp_endpoint: (!cdp_endpoint.is_empty()).then_some(cdp_endpoint),
        profile_dir,
    }
}

/// Process args for the managed browser instance; audio stays muted even with extra args.
pub fn browser_launch_args(port: u16, profile_dir: &Path, extra_args: &[String]) -> Vec<String> {
    let mut args = vec![
        format!("--remote-debugging-port={port}"),
        format!("--user-data-dir={}", profile_dir.display()),
        "--no-first-run".to_owned(),
        "--no-default-browser-check".to_owned(),
        "--window-size=1366,768".to_owned(),
        "--headless=new".to_owned(),
        "--mute-audio".to_owned(),
        // Going back would bring a filled document back to life, with its values and past scripts.
        "--disable-back-forward-cache".to_owned(),
    ];
    args.extend(extra_args.iter().cloned());
    if !args
        .iter()
        .any(|arg| arg.contains("--disable-blink-features"))
    {
        args.push("--disable-blink-features=AutomationControlled".to_owned());
    }
    args
}

pub fn host_platform() -> &'static str {
    if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}

fn user_agent_os(platform: &str) -> &'static str {
    match platform {
        "win32" => "Windows NT 10.0; Win64; x64",
        "darwin" => "Macintosh; Intel Mac OS X 10_15_7",
        _ => "X11; Linux x86_64",
    }
}

fn browser_major(version: &str) -> String {
    let raw = version.trim();
    if raw.is_empty() {
        "130".to_owned()
    } else {
        raw.split('.').next().unwrap_or("130").to_owned()
    }
}

/// Regular Chrome user agent for the running build; headless Chromium says HeadlessChrome.
pub fn chrome_user_agent(version: &str, platform: &str) -> String {
    format!(
        "Mozilla/5.0 ({}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{}.0.0.0 Safari/537.36",
        user_agent_os(platform),
        browser_major(version)
    )
}

/// User agent matching the real installed browser, including Edge's `Edg/` token.
pub fn browser_user_agent_with_platform(
    kind: BrowserKind,
    version: &str,
    platform: &str,
) -> String {
    let base = chrome_user_agent(version, platform);
    if kind == BrowserKind::Msedge {
        format!("{base} Edg/{}.0.0.0", browser_major(version))
    } else {
        base
    }
}

pub fn browser_user_agent(kind: BrowserKind, version: &str) -> String {
    browser_user_agent_with_platform(kind, version, host_platform())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserAgentMetadata {
    pub platform: String,
    pub platform_version: String,
    pub architecture: String,
    pub model: String,
    pub mobile: bool,
    pub bitness: String,
    pub wow64: bool,
}

/// Platform client hints to pair with the overridden user agent. Brand lists are left unset
/// so the browser keeps its native ones.
pub fn browser_user_agent_metadata_with_platform(platform: &str) -> UserAgentMetadata {
    UserAgentMetadata {
        platform: match platform {
            "win32" => "Windows",
            "darwin" => "macOS",
            _ => "Linux",
        }
        .to_owned(),
        platform_version: match platform {
            "win32" => "10.0.0",
            "darwin" => "14.0.0",
            _ => "5.0.0",
        }
        .to_owned(),
        architecture: if cfg!(target_arch = "aarch64") {
            "arm"
        } else {
            "x86"
        }
        .to_owned(),
        model: String::new(),
        mobile: false,
        bitness: if cfg!(target_pointer_width = "32") {
            "32"
        } else {
            "64"
        }
        .to_owned(),
        wow64: false,
    }
}

pub fn browser_user_agent_metadata() -> UserAgentMetadata {
    browser_user_agent_metadata_with_platform(host_platform())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedBrowser {
    pub executable_path: PathBuf,
    pub kind: BrowserKind,
}
