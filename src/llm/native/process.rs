//! Finds and runs an official client installed on this machine, never through a shell.
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command};

use super::client::NativeClientId;
use crate::tools::context::child_env;

const NPM_SHIM: &str = r#""%(?:dp0|~dp0)%?\\?([^"%]+\.(?:c|m)?js)""#;
const CUT_MS: u64 = 5_000;

fn is_file(path: &Path) -> bool {
    path.is_file()
}

fn path_env() -> String {
    std::env::vars_os()
        .find(|(key, _)| key.to_string_lossy().eq_ignore_ascii_case("PATH"))
        .map(|(_, value)| value.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// Absolute path of a program on PATH. The current folder never counts.
pub fn find_program(name: &str) -> Option<PathBuf> {
    let path = path_env();
    let delimiter = if cfg!(windows) { ';' } else { ':' };
    let names: Vec<String> = if cfg!(windows) {
        vec![format!("{name}.exe"), format!("{name}.cmd")]
    } else {
        vec![name.to_owned()]
    };
    for folder in path.split(delimiter) {
        let folder = folder.trim_matches('"');
        if folder.is_empty() {
            continue;
        }
        let folder = Path::new(folder);
        if !folder.is_absolute() {
            continue;
        }
        for file in &names {
            let candidate = folder.join(file);
            if is_file(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

/// A Windows launcher needs a shell, so the script it points to runs with Node directly.
fn command_of(path: &Path) -> Result<(PathBuf, Vec<String>), String> {
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("");
    let ext = extension.to_ascii_lowercase();
    if ext == "js" || ext == "mjs" || ext == "cjs" {
        let node = find_program("node").ok_or_else(|| "unknown launcher".to_owned())?;
        return Ok((node, vec![path.to_string_lossy().into_owned()]));
    }
    if !cfg!(windows) || ext != "cmd" {
        return Ok((path.to_path_buf(), Vec::new()));
    }
    let content = fs::read_to_string(path).map_err(|error| error.to_string())?;
    let pattern = regex::Regex::new(NPM_SHIM).map_err(|error| error.to_string())?;
    let script = pattern
        .captures(&content)
        .and_then(|captures| captures.get(1))
        .map(|found| found.as_str().to_owned())
        .ok_or_else(|| "unknown launcher".to_owned())?;
    let beside = path.parent().unwrap_or(Path::new(".")).join("node.exe");
    let file = if is_file(&beside) {
        beside
    } else {
        find_program("node").unwrap_or_else(|| PathBuf::from("node"))
    };
    let script_path = path.parent().unwrap_or(Path::new(".")).join(script);
    Ok((file, vec![script_path.to_string_lossy().into_owned()]))
}

/// Spawned program: the launcher, its script argument and the pipes the caller takes.
pub struct Spawned {
    pub program: Program,
    pub stdin: ChildStdin,
    pub stdout: ChildStdout,
    pub stderr: ChildStderr,
}

/// One child process that can be ended as a whole tree.
pub struct Program {
    child: Arc<Mutex<Child>>,
    pub pid: Option<u32>,
}

impl Program {
    pub fn stop(&self) {
        let mut guard = self
            .child
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let _ = guard.start_kill();
        drop(guard);
        if let Some(pid) = self.pid {
            if cfg!(windows) {
                let _ = std::process::Command::new("taskkill")
                    .args(["/pid", &pid.to_string(), "/t", "/f"])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn();
            } else {
                let _ = std::process::Command::new("kill")
                    .args(["-9", &format!("-{pid}")])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn();
            }
        }
    }
}

/// Watches a program end and reports its exit code; the callback runs once.
pub fn watch_exit(program: &Program, on_exit: Arc<dyn Fn(Option<i32>) + Send + Sync>) {
    let child = program.child.clone();
    tokio::spawn(async move {
        loop {
            let status = {
                let mut guard = child
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                guard.try_wait()
            };
            match status {
                Ok(Some(status)) => {
                    on_exit(status.code());
                    return;
                }
                Ok(None) => tokio::time::sleep(Duration::from_millis(20)).await,
                Err(_) => {
                    on_exit(None);
                    return;
                }
            }
        }
    });
}

pub fn start_program(
    path: &Path,
    args: &[String],
    options: &ProgramOptions,
) -> Result<Spawned, String> {
    let (file, prefix) = command_of(path)?;
    let mut command = Command::new(file);
    command
        .args(prefix)
        .args(args)
        .current_dir(&options.cwd)
        .env_clear()
        .envs(&options.env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command.spawn().map_err(|error| error.to_string())?;
    let pid = child.id();
    let stdin = child.stdin.take().ok_or_else(|| "no stdin".to_owned())?;
    let stdout = child.stdout.take().ok_or_else(|| "no stdout".to_owned())?;
    let stderr = child.stderr.take().ok_or_else(|| "no stderr".to_owned())?;
    Ok(Spawned {
        program: Program {
            child: Arc::new(Mutex::new(child)),
            pid,
        },
        stdin,
        stdout,
        stderr,
    })
}

pub struct ProgramOptions {
    pub env: BTreeMap<String, String>,
    pub cwd: PathBuf,
}

pub fn drain_stream(mut stream: impl tokio::io::AsyncRead + Unpin + Send + 'static) {
    tokio::spawn(async move {
        let mut buffer = [0u8; 4096];
        while let Ok(read) = stream.read(&mut buffer).await {
            if read == 0 {
                break;
            }
        }
    });
}

/// Sends UTF-8 text through a pipe; an error means the program ended.
pub async fn write_line(stdin: &mut ChildStdin, text: &str) {
    let _ = stdin.write_all(text.as_bytes()).await;
    let _ = stdin.flush().await;
}

/// A client that does not let go of what was cut is opened again instead.
pub async fn cut_in_time<F: std::future::Future>(ending: F) -> Result<(), String> {
    match tokio::time::timeout(Duration::from_millis(CUT_MS), ending).await {
        Ok(_) => Ok(()),
        Err(_) => Err("still answering".to_owned()),
    }
}

/// Environment of an official client: the minimal allowlist plus what it needs to find the plan.
pub fn child_env_with(kept: &[&str], extra: BTreeMap<String, String>) -> BTreeMap<String, String> {
    let mut values = extra;
    for name in kept {
        if let Some(value) = std::env::var(name).ok().filter(|value| !value.is_empty())
            && !values.contains_key(*name)
        {
            values.insert((*name).to_owned(), value);
        }
    }
    child_env(&values)
}

/// Runs a program to completion with bounded patience and returns its stdout when it exits cleanly.
pub async fn run_once(
    path: &Path,
    args: &[String],
    options: &ProgramOptions,
    input: Option<&str>,
    timeout_ms: u64,
) -> Option<String> {
    let spawned = start_program(path, args, options).ok()?;
    let Spawned {
        program,
        mut stdin,
        mut stdout,
        stderr,
    } = spawned;
    if let Some(input) = input {
        write_line(&mut stdin, input).await;
    }
    drop(stdin);
    drain_stream(stderr);
    let work_child = program.child.clone();
    let work = async move {
        let mut out = Vec::new();
        let _ = stdout.read_to_end(&mut out).await;
        let code = loop {
            let status = {
                let mut guard = work_child
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                guard.try_wait()
            };
            match status {
                Ok(Some(status)) => break status.code(),
                Ok(None) => tokio::time::sleep(Duration::from_millis(10)).await,
                Err(_) => break None,
            }
        };
        (code, out)
    };
    match tokio::time::timeout(Duration::from_millis(timeout_ms), work).await {
        Ok((Some(0), out)) => Some(String::from_utf8_lossy(&out).into_owned()),
        Ok((_, _)) => None,
        Err(_) => {
            program.stop();
            None
        }
    }
}

/// Reads line-delimited output from a child stdout, calling `on_line` for each line.
pub async fn read_lines(mut stdout: ChildStdout, on_line: Arc<dyn Fn(String) + Send + Sync>) {
    let mut reader = BufReader::new(&mut stdout);
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line).await {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                let trimmed = line.trim_end_matches(['\r', '\n']);
                if !trimmed.is_empty() {
                    on_line(trimmed.to_owned());
                }
            }
        }
    }
}

static FOLDERS: OnceLock<Mutex<BTreeMap<&'static str, PathBuf>>> = OnceLock::new();

fn folder_pid(rest: &str) -> Option<u32> {
    let end = rest.find('-')?;
    if end == 0 || !rest[..end].bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    rest[..end].parse().ok()
}

#[cfg(windows)]
fn alive(pid: u32) -> bool {
    use windows::Win32::Foundation::{CloseHandle, GetLastError};
    use windows::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    if pid == 0 {
        return false;
    }
    unsafe {
        match OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
            Ok(handle) => {
                let _ = CloseHandle(handle);
                true
            }
            Err(_) => GetLastError().0 == 5,
        }
    }
}

#[cfg(not(windows))]
fn alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    if std::path::Path::new("/proc").is_dir() {
        return std::path::Path::new(&format!("/proc/{pid}")).exists();
    }
    std::process::Command::new("kill")
        .args(["-0", &pid.to_string()])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

fn clean_old_folders(prefix: &str) {
    clean_old_folders_in(&std::env::temp_dir(), prefix);
}

fn clean_old_folders_in(dir: &Path, prefix: &str) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        let Some(rest) = name.strip_prefix(prefix) else {
            continue;
        };
        let Some(pid) = folder_pid(rest) else {
            continue;
        };
        if alive(pid) {
            continue;
        }
        let _ = fs::remove_dir_all(entry.path());
    }
}

/// One private folder per client and process, so the path a model reads stays the same between turns.
pub fn private_folder(client: NativeClientId) -> PathBuf {
    let map = FOLDERS.get_or_init(|| Mutex::new(BTreeMap::new()));
    let mut guard = map.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(known) = guard.get(client.as_str()) {
        return known.clone();
    }
    let prefix = format!("kou-{}-", client.as_str());
    clean_old_folders(&prefix);
    let folder = std::env::temp_dir().join(format!(
        "{prefix}{}-{}",
        std::process::id(),
        super::client::random_uuid()
    ));
    let _ = fs::create_dir_all(&folder);
    guard.insert(client.as_str(), folder.clone());
    folder
}

#[cfg(test)]
mod tests;
