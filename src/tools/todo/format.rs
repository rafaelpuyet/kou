use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;

use serde_json::json;

use super::scope::actor_name;
use super::store::TodoItem;

pub(super) fn context_line(now: &str, text: &str) -> String {
    let stamp: String = now.chars().take(16).collect();
    format!(
        "[{} · {}] {}",
        stamp.replace('T', " "),
        actor_name(),
        text.trim()
    )
}

pub(super) fn append_line(current: Option<&str>, line: &str) -> Option<String> {
    if line.trim().is_empty() {
        return current.map(str::to_owned);
    }
    match current {
        Some(text) if !text.trim().is_empty() => Some(format!("{text}\n{line}")),
        _ => Some(line.to_owned()),
    }
}

pub(super) fn append_close(
    data_dir: &Path,
    item: &TodoItem,
    resolution: &str,
    now: &str,
) -> std::io::Result<()> {
    let dir = data_dir.join("todo");
    fs::create_dir_all(&dir)?;
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("closures.jsonl"))?;
    let line = json!({
        "id": item.id,
        "title": item.title,
        "content": item.content.clone().unwrap_or_default(),
        "context": item.context.clone().unwrap_or_default(),
        "due": item.due,
        "record": item.record,
        "resolution": resolution,
        "actor": actor_name(),
        "closedAt": now,
    });
    writeln!(file, "{line}")
}
