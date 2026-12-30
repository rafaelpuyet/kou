use std::collections::HashSet;
use std::fs;
use std::path::Path;
use std::sync::{LazyLock, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use chrono::{DateTime, SecondsFormat, Utc};

use super::archive::ARCHIVE_DIR;
use super::name::assert_skill_name;
use super::product::read_product_manifest;
use crate::memory::path_util::{absolute, comparable};

const DEFAULT_STALE_DAYS: f64 = 14.0;
const DEFAULT_ARCHIVE_DAYS: f64 = 30.0;

static STALE: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

/// Passive curator: it is deterministic and never deletes; it only archives or reactivates.
#[derive(Debug, Clone, Default)]
pub struct CuratorOptions {
    pub stale_after_days: Option<f64>,
    pub archive_after_days: Option<f64>,
    pub now: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CuratorResult {
    pub marked_stale: Vec<String>,
    pub archived: Vec<String>,
    pub reactivated: Vec<String>,
    pub reviewed: usize,
}

fn days_to_ms(days: f64) -> f64 {
    days * 24.0 * 60.0 * 60.0 * 1000.0
}

fn system_time_ms(time: SystemTime) -> f64 {
    match time.duration_since(UNIX_EPOCH) {
        Ok(duration) => duration.as_secs_f64() * 1000.0,
        Err(error) => -(error.duration().as_secs_f64() * 1000.0),
    }
}

fn modified_ms(path: &Path) -> Option<f64> {
    fs::metadata(path)
        .ok()
        .and_then(|meta| meta.modified().ok())
        .map(system_time_ms)
}

fn last_touched_ms(skill_dir: &Path) -> f64 {
    let Some(dir) = modified_ms(skill_dir) else {
        return 0.0;
    };
    let Some(file) = modified_ms(&skill_dir.join("SKILL.md")) else {
        return 0.0;
    };
    dir.max(file)
}

pub fn prune_skills(skills_dir: &Path, opts: &CuratorOptions) -> CuratorResult {
    let root = absolute(skills_dir);
    let now = opts.now.unwrap_or_else(Utc::now);
    let now_ms = now.timestamp_millis() as f64;
    let stale_ms = days_to_ms(opts.stale_after_days.unwrap_or(DEFAULT_STALE_DAYS));
    let archive_ms = days_to_ms(opts.archive_after_days.unwrap_or(DEFAULT_ARCHIVE_DAYS));
    let mut result = CuratorResult::default();
    let Ok(entries) = fs::read_dir(&root) else {
        return result;
    };
    let mut dirs: Vec<String> = entries
        .flatten()
        .filter(|entry| entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false))
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .filter(|name| name != ARCHIVE_DIR)
        .collect();
    dirs.sort();
    let product: HashSet<String> = read_product_manifest(&root).into_keys().collect();
    let root_key = comparable(&root);
    for name in dirs {
        if product.contains(&name) || assert_skill_name(&name).is_err() {
            continue;
        }
        let skill_dir = root.join(&name);
        if !skill_dir.join("SKILL.md").is_file() {
            continue;
        }
        result.reviewed += 1;
        let key = format!("{root_key}\0{name}");
        let anchor_ms = last_touched_ms(&skill_dir);
        if !anchor_ms.is_finite() || anchor_ms == 0.0 {
            continue;
        }
        let age = (now_ms - anchor_ms).max(0.0);
        if age >= archive_ms {
            let stamp = now
                .to_rfc3339_opts(SecondsFormat::Millis, true)
                .replace([':', '.'], "-");
            let archive_dest = root.join(ARCHIVE_DIR);
            if fs::create_dir_all(&archive_dest).is_ok() {
                let dest = archive_dest.join(format!("{name}-{stamp}"));
                if fs::rename(&skill_dir, &dest).is_ok() {
                    if let Ok(mut stale) = STALE.lock() {
                        stale.remove(&key);
                    }
                    result.archived.push(name);
                }
            }
        } else if age >= stale_ms {
            if let Ok(mut stale) = STALE.lock()
                && stale.insert(key)
            {
                result.marked_stale.push(name);
            }
        } else if let Ok(mut stale) = STALE.lock()
            && stale.remove(&key)
        {
            result.reactivated.push(name);
        }
    }
    result
}
