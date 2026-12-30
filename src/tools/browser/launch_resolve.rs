//! Launch resolution, ports and process lifecycle for the managed browser.
use std::collections::HashMap;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use tokio::process::Child;

use super::launch::{BrowserKind, BrowserLaunchOptions, ResolvedBrowser};

fn kind_from_path(path: &str) -> BrowserKind {
    let lower = path.to_lowercase();
    if lower.contains("msedge")
        || lower.contains("microsoft edge")
        || lower.contains("microsoft/edge")
    {
        BrowserKind::Msedge
    } else if lower.contains("google/chrome") || lower.contains("google chrome") {
        BrowserKind::Chrome
    } else {
        BrowserKind::Chromium
    }
}

fn path_binary(name: &str, env: &HashMap<String, String>, platform: &str) -> Option<PathBuf> {
    let raw = env
        .get("PATH")
        .or_else(|| env.get("Path"))
        .cloned()
        .unwrap_or_default();
    let delimiter = if platform == "win32" { ';' } else { ':' };
    for dir in raw.split(delimiter) {
        if dir.is_empty() {
            continue;
        }
        let file = if platform == "win32" {
            format!("{name}.exe")
        } else {
            name.to_owned()
        };
        let candidate = Path::new(dir).join(file);
        if candidate.exists() {
            return Some(candidate);
        }
    }
    None
}

fn env_root(env: &HashMap<String, String>, key: &str) -> Option<PathBuf> {
    env.get(key)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn chrome_candidates(env: &HashMap<String, String>, platform: &str) -> Vec<PathBuf> {
    if platform == "win32" {
        let mut roots: Vec<PathBuf> = ["PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"]
            .into_iter()
            .filter_map(|key| env_root(env, key))
            .collect();
        let mut candidates: Vec<PathBuf> = roots
            .drain(..)
            .map(|root| {
                root.join("Google")
                    .join("Chrome")
                    .join("Application")
                    .join("chrome.exe")
            })
            .collect();
        candidates.push(PathBuf::from(
            "C:/Program Files/Google/Chrome/Application/chrome.exe",
        ));
        candidates.push(PathBuf::from(
            "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
        ));
        return candidates;
    }
    if platform == "darwin" {
        let home = env.get("HOME").cloned().unwrap_or_default();
        return vec![
            PathBuf::from("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
            Path::new(&home).join("Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
        ];
    }
    ["google-chrome", "google-chrome-stable"]
        .into_iter()
        .filter_map(|name| path_binary(name, env, platform))
        .collect()
}

fn edge_candidates(env: &HashMap<String, String>, platform: &str) -> Vec<PathBuf> {
    if platform == "win32" {
        let mut roots: Vec<PathBuf> = ["PROGRAMFILES(X86)", "PROGRAMFILES", "LOCALAPPDATA"]
            .into_iter()
            .filter_map(|key| env_root(env, key))
            .collect();
        let mut candidates: Vec<PathBuf> = roots
            .drain(..)
            .map(|root| {
                root.join("Microsoft")
                    .join("Edge")
                    .join("Application")
                    .join("msedge.exe")
            })
            .collect();
        candidates.push(PathBuf::from(
            "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
        ));
        candidates.push(PathBuf::from(
            "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
        ));
        return candidates;
    }
    if platform == "darwin" {
        let home = env.get("HOME").cloned().unwrap_or_default();
        return vec![
            PathBuf::from("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
            Path::new(&home).join("Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
        ];
    }
    ["microsoft-edge", "microsoft-edge-stable"]
        .into_iter()
        .filter_map(|name| path_binary(name, env, platform))
        .collect()
}

fn first_existing(paths: Vec<PathBuf>) -> Option<PathBuf> {
    paths.into_iter().find(|candidate| candidate.exists())
}

/// Resolves the browser kou drives: installed Chrome, then Edge, then bundled Chromium.
pub fn resolve_browser_executable(
    opts: &BrowserLaunchOptions,
    bundled_path: &Path,
    env: &HashMap<String, String>,
    platform: &str,
) -> Result<ResolvedBrowser, String> {
    if let Some(executable_path) = &opts.executable_path {
        let path = PathBuf::from(executable_path);
        if !path.exists() {
            return Err(format!("browser executable not found: {executable_path}"));
        }
        return Ok(ResolvedBrowser {
            kind: kind_from_path(executable_path),
            executable_path: path,
        });
    }
    let channel = opts
        .channel
        .as_deref()
        .map(|value| value.trim().to_lowercase())
        .unwrap_or_default();
    if channel == "chrome" {
        let Some(path) = first_existing(chrome_candidates(env, platform)) else {
            return Err(
                "Google Chrome not found; install it or set KOU_BROWSER_EXECUTABLE".to_owned(),
            );
        };
        return Ok(ResolvedBrowser {
            executable_path: path,
            kind: BrowserKind::Chrome,
        });
    }
    if channel == "msedge" || channel == "edge" {
        let Some(path) = first_existing(edge_candidates(env, platform)) else {
            return Err(
                "Microsoft Edge not found; install it or set KOU_BROWSER_EXECUTABLE".to_owned(),
            );
        };
        return Ok(ResolvedBrowser {
            executable_path: path,
            kind: BrowserKind::Msedge,
        });
    }
    if channel == "chromium" {
        if !bundled_path.exists() {
            return Err(
                "Patchright Chromium not found; run npx patchright install chromium".to_owned(),
            );
        }
        return Ok(ResolvedBrowser {
            executable_path: bundled_path.to_path_buf(),
            kind: BrowserKind::Chromium,
        });
    }
    if !channel.is_empty() {
        return Err(format!(
            "unsupported browser channel: {}",
            opts.channel.as_deref().unwrap_or(&channel)
        ));
    }
    if let Some(path) = first_existing(chrome_candidates(env, platform)) {
        return Ok(ResolvedBrowser {
            executable_path: path,
            kind: BrowserKind::Chrome,
        });
    }
    if let Some(path) = first_existing(edge_candidates(env, platform)) {
        return Ok(ResolvedBrowser {
            executable_path: path,
            kind: BrowserKind::Msedge,
        });
    }
    if bundled_path.exists() {
        return Ok(ResolvedBrowser {
            executable_path: bundled_path.to_path_buf(),
            kind: BrowserKind::Chromium,
        });
    }
    Err(
        "no browser found; install Chrome or Edge, or run npx patchright install chromium"
            .to_owned(),
    )
}

pub fn free_port() -> std::io::Result<u16> {
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    listener.local_addr().map(|addr| addr.port())
}

pub async fn wait_for_cdp(
    endpoint: &str,
    child: &mut Child,
    timeout_ms: u64,
) -> Result<(), String> {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let version_url = format!("{endpoint}/json/version");
    let client = reqwest::Client::new();
    while Instant::now() < deadline {
        if let Ok(Some(status)) = child.try_wait() {
            let code = status
                .code()
                .map(|value| value.to_string())
                .unwrap_or_else(|| "null".to_owned());
            return Err(format!(
                "browser exited before CDP was ready (code {code}, signal null)"
            ));
        }
        let request = client.get(&version_url).send();
        if let Ok(Ok(response)) = tokio::time::timeout(Duration::from_millis(800), request).await
            && response.status().is_success()
        {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    Err(format!("browser did not expose CDP at {endpoint}"))
}

pub async fn stop_process_tree(child: &mut Child) {
    if let Ok(Some(_)) = child.try_wait() {
        return;
    }
    #[cfg(windows)]
    {
        if let Some(pid) = child.id() {
            let status = tokio::process::Command::new("taskkill")
                .args(["/pid", &pid.to_string(), "/T", "/F"])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .await;
            if status.map(|value| value.success()).unwrap_or(false) {
                return;
            }
        }
        let _ = child.kill().await;
    }
    #[cfg(not(windows))]
    {
        if let Some(pid) = child.id() {
            let status = tokio::process::Command::new("kill")
                .args(["-9", &format!("-{pid}")])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .await;
            if status.map(|value| value.success()).unwrap_or(false) {
                return;
            }
        }
        let _ = child.kill().await;
    }
}
