//! Administrative terminal commands: pairing, devices, updates and MCP configuration.
//! The terminal never sends prompts or reads conversations; output never includes secrets.
mod host;
mod pair;

use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

use crate::config::{ConfigError, ensure_data_dirs, load_config};
use crate::gateway::devices::DeviceStore;
use crate::mcp::{
    McpManifestError, McpTransport, mark_mcp_reload, mcp_file_configs, remove_mcp_server,
    upsert_mcp_server,
};
use crate::storage::open_db;

const USAGE: &str = "kou serve
kou pair
kou update [--check]
kou devices list
kou devices revoke <id>
kou mcp list
kou mcp add <name> --command <program> [--args \"a b\"] [--env KEY=value ...]
kou mcp add <name> --url <url>
kou mcp remove <name>
kou mcp restart
kou --help";

#[derive(Debug, thiserror::Error)]
pub enum CliError {
    #[error("unknown command: {0}")]
    UnknownCommand(String),
    #[error("{0}")]
    Message(String),
    #[error(transparent)]
    Config(#[from] ConfigError),
}

impl CliError {
    fn message(message: impl Into<String>) -> Self {
        CliError::Message(message.into())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CliOutcome {
    /// The daemon should start serving; the binary owns the server loop.
    Serve,
    /// Text to print to stdout; exit code is zero.
    Print(String),
}

impl CliOutcome {
    pub fn text(&self) -> Option<&str> {
        match self {
            CliOutcome::Serve => None,
            CliOutcome::Print(text) => Some(text),
        }
    }

    pub fn exit_code(&self) -> i32 {
        0
    }
}

/// Optional overrides for the gateway settings otherwise read from `kou.config.json`; hosts and
/// tests use them to point commands at another public URL, tunnel choice or local port.
#[derive(Clone, Default)]
pub struct CliOptions {
    pub public_url: Option<String>,
    pub open_tunnel: Option<bool>,
    pub port: Option<u16>,
}

/// Runs a CLI command and returns what to print (or that the server should start).
pub fn run(args: &[String], cwd: &Path) -> Result<CliOutcome, CliError> {
    run_with(args, cwd, CliOptions::default())
}

pub fn run_with(args: &[String], cwd: &Path, options: CliOptions) -> Result<CliOutcome, CliError> {
    let command = args.first().map(String::as_str).unwrap_or("serve");
    match command {
        "serve" => Ok(CliOutcome::Serve),
        "-h" | "--help" | "help" => Ok(CliOutcome::Print(USAGE.to_owned())),
        "pair" => pair::pair(cwd, &options),
        "devices" => devices(
            cwd,
            args.get(1).map(String::as_str),
            args.get(2).map(String::as_str),
            &options,
        ),
        "update" => host::update(cwd, &args[1..], &options),
        "mcp" => mcp(cwd, args.get(1).map(String::as_str), &args[2..]),
        other => Err(CliError::UnknownCommand(other.to_owned())),
    }
}

struct CliSettings {
    data_dir: PathBuf,
    public_url: Option<String>,
    open_tunnel: Option<bool>,
    port: Option<u16>,
}

fn load_settings(cwd: &Path) -> Result<CliSettings, CliError> {
    let config = load_config(cwd)?;
    let data_dir =
        ensure_data_dirs(&config, cwd).map_err(|error| CliError::message(error.to_string()))?;
    let push = config
        .raw_extras
        .get("gateway")
        .and_then(Value::as_object)
        .and_then(|gateway| gateway.get("push"))
        .and_then(Value::as_object);
    let public_url = push
        .and_then(|push| push.get("publicUrl"))
        .and_then(Value::as_str)
        .map(|value| value.trim().trim_end_matches('/'))
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    let open_tunnel = push
        .and_then(|push| push.get("openTunnel"))
        .and_then(Value::as_bool);
    let port = push
        .and_then(|push| push.get("port"))
        .and_then(Value::as_u64)
        .and_then(|port| u16::try_from(port).ok())
        .filter(|port| *port > 0);
    Ok(CliSettings {
        data_dir,
        public_url,
        open_tunnel,
        port,
    })
}

fn resolve_data_dir(cwd: &Path) -> Result<PathBuf, CliError> {
    Ok(load_settings(cwd)?.data_dir)
}

fn iso_from_ms(ms: i64) -> String {
    chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ms)
        .map(|time| time.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .unwrap_or_default()
}

fn device_store(cwd: &Path) -> Result<DeviceStore, CliError> {
    let data_dir = resolve_data_dir(cwd)?;
    let db = open_db(&data_dir).map_err(|error| CliError::message(error.to_string()))?;
    Ok(DeviceStore::open(db))
}

fn devices(
    cwd: &Path,
    action: Option<&str>,
    id: Option<&str>,
    options: &CliOptions,
) -> Result<CliOutcome, CliError> {
    match action {
        Some("list") => {
            let store = device_store(cwd)?;
            let devices = store
                .list()
                .map_err(|error| CliError::message(error.to_string()))?;
            if devices.is_empty() {
                return Ok(CliOutcome::Print("No devices paired.".to_owned()));
            }
            let lines = devices
                .iter()
                .map(|device| {
                    let created = iso_from_ms(device.created_at);
                    let seen = device
                        .last_seen
                        .map(iso_from_ms)
                        .unwrap_or_else(|| "never".to_owned());
                    let state = if device.revoked { "revoked" } else { "active" };
                    format!(
                        "{}  {}  {state}  created={created}  lastSeen={seen}",
                        device.id, device.name
                    )
                })
                .collect::<Vec<_>>()
                .join("\n");
            Ok(CliOutcome::Print(lines))
        }
        Some("revoke") => host::revoke(cwd, id, options),
        _ => Ok(CliOutcome::Print(USAGE.to_owned())),
    }
}

fn value_after(args: &[String], flag: &str) -> Option<String> {
    args.iter()
        .position(|arg| arg == flag)
        .and_then(|index| args.get(index + 1).cloned())
}

fn values_after(args: &[String], flag: &str) -> Vec<String> {
    let mut values = Vec::new();
    for pair in args.windows(2) {
        if pair[0] == flag {
            values.push(pair[1].clone());
        }
    }
    values
}

fn manifest_error(error: McpManifestError) -> CliError {
    CliError::message(error.message)
}

fn mcp_action(
    action: Option<&str>,
    data_dir: &Path,
    rest: &[String],
) -> Result<CliOutcome, CliError> {
    match action {
        Some("list") => {
            let configs = mcp_file_configs(data_dir);
            if configs.is_empty() {
                return Ok(CliOutcome::Print("No MCP servers configured.".to_owned()));
            }
            let lines = configs
                .iter()
                .map(|server| match server.transport {
                    McpTransport::Stdio => {
                        let command = server.command.clone().unwrap_or_default();
                        let args = server
                            .args
                            .as_ref()
                            .map(|args| args.join(" "))
                            .unwrap_or_default();
                        format!("{} — stdio: {command} {args}", server.name)
                            .trim_end()
                            .to_owned()
                    }
                    McpTransport::Http => format!(
                        "{} — http: {}",
                        server.name,
                        server.url.clone().unwrap_or_default()
                    ),
                })
                .collect::<Vec<_>>()
                .join("\n");
            Ok(CliOutcome::Print(lines))
        }
        Some("add") => {
            let Some(name) = rest.first().map(String::as_str) else {
                return Ok(CliOutcome::Print(USAGE.to_owned()));
            };
            if name.is_empty() || name.starts_with('-') {
                return Ok(CliOutcome::Print(USAGE.to_owned()));
            }
            let command = value_after(rest, "--command");
            let url = value_after(rest, "--url");
            if command.is_some() == url.is_some() {
                return Ok(CliOutcome::Print(
                    "Pass --command or --url, only one.".to_owned(),
                ));
            }
            let mut entry = Map::new();
            entry.insert("name".to_owned(), Value::String(name.to_owned()));
            if let Some(command) = command {
                entry.insert("command".to_owned(), Value::String(command));
                if let Some(raw_args) = value_after(rest, "--args") {
                    let trimmed = raw_args.trim();
                    if !trimmed.is_empty() {
                        let args: Vec<Value> = trimmed
                            .split_whitespace()
                            .map(|arg| Value::String(arg.to_owned()))
                            .collect();
                        entry.insert("args".to_owned(), Value::Array(args));
                    }
                }
                let env = values_after(rest, "--env");
                if !env.is_empty() {
                    let mut map = Map::new();
                    for pair in env {
                        let (key, value) = pair.split_once('=').unwrap_or((pair.as_str(), ""));
                        map.insert(key.to_owned(), Value::String(value.to_owned()));
                    }
                    entry.insert("env".to_owned(), Value::Object(map));
                }
            } else if let Some(url) = url {
                entry.insert("url".to_owned(), Value::String(url));
            }
            upsert_mcp_server(data_dir, &Value::Object(entry)).map_err(manifest_error)?;
            Ok(CliOutcome::Print(format!(
                "Server \"{name}\" saved. Restart MCP with: kou mcp restart"
            )))
        }
        Some("remove") => {
            let Some(name) = rest.first().map(String::as_str) else {
                return Ok(CliOutcome::Print(USAGE.to_owned()));
            };
            let exists = mcp_file_configs(data_dir)
                .iter()
                .any(|server| server.name == name);
            if !exists {
                return Ok(CliOutcome::Print(format!(
                    "Server \"{name}\" does not exist."
                )));
            }
            remove_mcp_server(data_dir, Some(&Value::String(name.to_owned())))
                .map_err(manifest_error)?;
            Ok(CliOutcome::Print(format!(
                "Server \"{name}\" removed. Restart MCP with: kou mcp restart"
            )))
        }
        Some("restart") => {
            mark_mcp_reload(data_dir).map_err(manifest_error)?;
            Ok(CliOutcome::Print("MCP is reloading.".to_owned()))
        }
        _ => Ok(CliOutcome::Print(USAGE.to_owned())),
    }
}

fn mcp(cwd: &Path, action: Option<&str>, rest: &[String]) -> Result<CliOutcome, CliError> {
    let data_dir = resolve_data_dir(cwd)?;
    mcp_action(action, &data_dir, rest)
}
