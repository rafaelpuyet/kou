//! The private configuration of one Antigravity run: only the harness's prompt and tools, nothing of the person's.
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde_json::json;

use super::client::{NativeClientId, random_uuid};
use super::process::private_folder;
use super::tool_server::ToolServer;

pub const AGENT: &str = "kou";

struct Installation {
    file: Option<PathBuf>,
    value: Option<String>,
}

static INSTALLATION: OnceLock<Mutex<Installation>> = OnceLock::new();

fn installation_state() -> &'static Mutex<Installation> {
    INSTALLATION.get_or_init(|| {
        Mutex::new(Installation {
            file: None,
            value: None,
        })
    })
}

pub fn keep_installation(data_dir: &Path) {
    let mut state = installation_state()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    state.file = Some(data_dir.join("antigravity-installation-id"));
    state.value = None;
}

fn is_uuid(value: &str) -> bool {
    let pattern =
        regex::Regex::new(r"^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$").expect("uuid regex");
    pattern.is_match(value)
}

/// Every run belongs to the same installation instead of looking like a new computer.
fn installation_id() -> String {
    let mut state = installation_state()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(value) = &state.value {
        return value.clone();
    }
    if let Some(file) = &state.file
        && let Ok(text) = std::fs::read_to_string(file)
    {
        let trimmed = text.trim().to_owned();
        if is_uuid(&trimmed) {
            state.value = Some(trimmed.clone());
            return trimmed;
        }
    }
    let value = random_uuid();
    if let Some(file) = &state.file {
        let _ = crate::atomic::write_atomic(file, &value);
        #[cfg(unix)]
        if let Ok(metadata) = std::fs::metadata(file) {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o600));
            let _ = metadata;
        }
    }
    state.value = Some(value.clone());
    value
}

pub struct AntigravityHome {
    /// Its configuration and its record of the conversation.
    pub home: PathBuf,
    /// An empty folder to work in.
    pub work: PathBuf,
    run: PathBuf,
}

impl AntigravityHome {
    pub fn run_path(&self) -> PathBuf {
        self.run.clone()
    }
}

fn write_private(home: &Path, folder: &str, name: &str, content: &str) {
    let directory = home.join(folder);
    let _ = std::fs::create_dir_all(&directory);
    let path = directory.join(name);
    let _ = std::fs::write(&path, content);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
}

pub fn create_home(system: &str, server: Option<&ToolServer>, names: &[String]) -> AntigravityHome {
    let run = private_folder(NativeClientId::Antigravity).join(format!("run-{}", random_uuid()));
    let home = run.join("home");
    let work = run.join("work");
    let _ = std::fs::create_dir_all(&work);
    let _ = std::fs::create_dir_all(&home);
    write_private(
        &home,
        "antigravity-cli",
        "installation_id",
        &installation_id(),
    );
    let agent = [
        "---",
        "name: kou",
        "description: Kou",
        "mainAgent: true",
        "subagent: false",
        "excludeDefaultComponents: true",
        "inheritMcp: true",
        "inheritCustomizations: false",
        "---",
        if system.trim().is_empty() {
            "Answer the user."
        } else {
            system
        },
        "",
    ]
    .join("\n");
    write_private(&home, "config/agents", "kou.md", &agent);
    if let Some(server) = server {
        let mut tool_map = serde_json::Map::new();
        for name in names {
            tool_map.insert(name.clone(), json!({ "eager": true }));
        }
        let config = json!({
            "mcpServers": {
                "kou": {
                    "serverUrl": server.url,
                    "headers": { "Authorization": format!("Bearer {}", server.token) },
                    "timeoutSeconds": -1,
                    "tools": tool_map
                }
            }
        });
        write_private(&home, "config", "mcp_config.json", &config.to_string());
    }
    AntigravityHome { home, work, run }
}
