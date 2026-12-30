//! The private configuration Grok runs with: nothing of the person's but their sign-in, which the client reads itself.
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use tokio::sync::watch;

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::client::{NativeClientId, random_uuid};
use super::grok_history::history_of;
use super::process::{child_env_with, private_folder};
use crate::llm::messages::ChatMessage;
use crate::llm::relay_session::current_provider_session_key;

const SERVER: &str = "kou";
pub const OWN_TOOL: &str = "kou__";
pub const USE_TOOL: &str = "use_tool";
const KEPT: [&str; 7] = [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "SSL_CERT_FILE",
];
const MAX_RESULT_BYTES: u64 = 2_000_000;
const SETTINGS: [(&str, &str); 5] = [
    ("GROK_DISABLE_AUTOUPDATER", "1"),
    ("GROK_MAX_RETRIES", "0"),
    ("GROK_MEMORY", "0"),
    ("GROK_WORKFLOWS", "0"),
    ("GROK_SUBAGENTS", "0"),
];

fn config_toml() -> String {
    format!(
        "[cli]\nauto_update = false\n\n[features]\ntelemetry = false\nfeedback = false\nturn_summary = false\ntitle_refresh = false\nweb_fetch = false\n\n[subagents]\nenabled = false\n\n[workflows]\nenabled = false\n\n[mcp]\nmax_output_bytes = {MAX_RESULT_BYTES}\n"
    )
}

/// An agent with none of the client's own tools: only the two that reach Kou's.
pub fn profile() -> Value {
    json!({
        "name": SERVER,
        "description": "Kou",
        "tools": [USE_TOOL],
        "disallowedTools": ["search_tool"],
        "agentsMd": false,
        "discoverSkills": false,
        "inheritSkills": false
    })
}

static IN_USE: OnceLock<Mutex<BTreeSet<String>>> = OnceLock::new();
/// Folders on their way out: a chat that goes on at once waits for its own.
static LEAVING: OnceLock<Mutex<HashMap<String, Arc<watch::Sender<bool>>>>> = OnceLock::new();

fn in_use() -> &'static Mutex<BTreeSet<String>> {
    IN_USE.get_or_init(|| Mutex::new(BTreeSet::new()))
}

fn leaving() -> &'static Mutex<HashMap<String, Arc<watch::Sender<bool>>>> {
    LEAVING.get_or_init(|| Mutex::new(HashMap::new()))
}

pub struct GrokHome {
    /// An empty folder to work in.
    pub work: PathBuf,
    home: PathBuf,
    pub env: BTreeMap<String, String>,
}

fn percent_encode(value: &Path) -> String {
    let text = value.to_string_lossy();
    let mut out = String::new();
    for byte in text.as_bytes() {
        match *byte {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'-'
            | b'_'
            | b'.'
            | b'!'
            | b'~'
            | b'*'
            | b'\''
            | b'('
            | b')' => out.push(*byte as char),
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

/// The service finds its cache by this id, so a conversation keeps its own from one message to the next.
async fn session_id_for(home: &Path, work: &Path, model: &str, system: &str) -> String {
    let key = current_provider_session_key();
    let identity = json!([key, model, system]);
    let digest = Sha256::digest(identity.to_string().as_bytes());
    let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    let own = format!(
        "{}-{}-4{}-8{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[13..16],
        &hex[17..20],
        &hex[20..32]
    );
    let waiter = if key.is_some() {
        leaving()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(&own)
            .map(|sender| sender.subscribe())
    } else {
        None
    };
    if let Some(mut waiter) = waiter {
        let _ = waiter.wait_for(|done| *done).await;
    }
    let folder = home.join("sessions").join(percent_encode(work)).join(&own);
    let exists = tokio::fs::try_exists(&folder).await.unwrap_or(false);
    let id = {
        let used = in_use()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if key.is_none() || used.contains(&own) || exists {
            random_uuid()
        } else {
            own
        }
    };
    in_use()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(id.clone());
    id
}

fn write_private(path: &Path, content: &str) {
    let _ = fs::write(path, content);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
}

async fn write_private_async(path: &Path, content: &str) {
    let _ = tokio::fs::write(path, content).await;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = tokio::fs::set_permissions(path, tokio::fs::Permissions::from_mode(0o600)).await;
    }
}

fn home_dir() -> PathBuf {
    std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."))
}

/// Kept while Kou runs, because the client takes seconds to prepare a new one.
pub fn grok_home() -> GrokHome {
    let raw = private_folder(NativeClientId::Grok);
    let root = fs::canonicalize(&raw).unwrap_or(raw);
    let home = root.join("home");
    let work = root.join("work");
    let _ = fs::create_dir_all(&home);
    let _ = fs::create_dir_all(&work);
    write_private(&home.join("config.toml"), &config_toml());
    let process_auth = std::env::var("GROK_AUTH_PATH")
        .ok()
        .filter(|value| !value.is_empty());
    let process_grok = std::env::var("GROK_HOME")
        .ok()
        .filter(|value| !value.is_empty());
    let auth_path = process_auth.unwrap_or_else(|| {
        process_grok
            .map(PathBuf::from)
            .unwrap_or_else(|| home_dir().join(".grok"))
            .join("auth.json")
            .to_string_lossy()
            .into_owned()
    });
    let mut extra: BTreeMap<String, String> = SETTINGS
        .iter()
        .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
        .collect();
    let home_text = home.to_string_lossy().into_owned();
    extra.insert("HOME".to_owned(), home_text.clone());
    extra.insert("USERPROFILE".to_owned(), home_text.clone());
    extra.insert("GROK_HOME".to_owned(), home_text);
    extra.insert("GROK_AUTH_PATH".to_owned(), auth_path);
    let env = child_env_with(&KEPT, extra);
    GrokHome { work, home, env }
}

impl GrokHome {
    pub fn folder_of(&self, session_id: &str) -> PathBuf {
        self.home
            .join("sessions")
            .join(percent_encode(&self.work))
            .join(session_id)
    }

    /// Writes a conversation as the client keeps its own and returns its id.
    pub async fn save(&self, model: &str, system: &str, messages: &[ChatMessage]) -> String {
        let session_id = session_id_for(&self.home, &self.work, model, system).await;
        let mut lines: Vec<Value> = vec![json!({ "type": "system", "content": system })];
        lines.extend(history_of(messages));
        let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let folder = self.folder_of(&session_id);
        let _ = tokio::fs::create_dir_all(&folder).await;
        let body: String = lines.iter().map(|line| format!("{line}\n")).collect();
        write_private_async(&folder.join("chat_history.jsonl"), &body).await;
        let summary = json!({
            "info": { "id": session_id, "cwd": self.work },
            "session_summary": "Kou",
            "generated_title": "Kou",
            "created_at": now,
            "updated_at": now,
            "num_messages": lines.len(),
            "num_chat_messages": lines.len(),
            "current_model_id": model,
            "next_trace_turn": 1,
            "chat_format_version": 1
        });
        write_private_async(&folder.join("summary.json"), &summary.to_string()).await;
        session_id
    }

    pub fn remove(&self, session_id: &str) {
        let folder = self.folder_of(session_id);
        let session = session_id.to_owned();
        let (sender, _) = watch::channel(false);
        let sender = Arc::new(sender);
        leaving()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(session.clone(), sender.clone());
        tokio::spawn(async move {
            for _ in 0..10 {
                if tokio::fs::remove_dir_all(&folder).await.is_ok() {
                    break;
                }
                if !tokio::fs::try_exists(&folder).await.unwrap_or(false) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            in_use()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(&session);
            {
                let mut map = leaving()
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if map
                    .get(&session)
                    .is_some_and(|current| Arc::ptr_eq(current, &sender))
                {
                    map.remove(&session);
                }
            }
            let _ = sender.send(true);
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn keeps_one_session_id_between_messages_and_never_shares_it() {
        let dir = tempfile::tempdir().unwrap();
        let home = GrokHome {
            work: dir.path().join("work"),
            home: dir.path().join("home"),
            env: BTreeMap::new(),
        };
        tokio::fs::create_dir_all(&home.home).await.unwrap();
        let messages = [ChatMessage::user("hello")];
        async fn ask(home: &GrokHome, key: &str, messages: &[ChatMessage]) -> String {
            crate::llm::relay_session::with_provider_session_key(key.to_owned(), async {
                home.save("mock-model", "system", messages).await
            })
            .await
        }
        let first = ask(&home, "chat:grok-stable-test", &messages).await;
        let concurrent = ask(&home, "chat:grok-stable-test", &messages).await;
        assert_ne!(first, concurrent, "a live conversation is not shared");
        home.remove(&first);
        let again = ask(&home, "chat:grok-stable-test", &messages).await;
        assert_eq!(again, first, "the chat finds its own session again");
        home.remove(&first);
        let worker = ask(&home, "worker:grok-stable-test", &messages).await;
        assert_ne!(worker, first, "a worker never shares a chat session");
    }
}
