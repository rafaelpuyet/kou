//! Passive skills curator: deterministic archival of unused skills, reactivation on use.
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::Value;

use crate::skills::primary_skill_dir;
use crate::skills::{CuratorOptions, CuratorResult, prune_skills};

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CuratorConfig {
    pub stale_after_days: f64,
    pub archive_after_days: f64,
    pub every_hours: f64,
}

impl Default for CuratorConfig {
    fn default() -> Self {
        CuratorConfig {
            stale_after_days: 14.0,
            archive_after_days: 30.0,
            every_hours: 168.0,
        }
    }
}

fn number(value: Option<&Value>, default: f64) -> f64 {
    value
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value >= 0.0)
        .unwrap_or(default)
}

/// Reads the `curator` block of the raw configuration; invalid values keep defaults.
pub fn curator_config(raw_config: &Value) -> CuratorConfig {
    let defaults = CuratorConfig::default();
    let Some(section) = raw_config.get("curator").and_then(Value::as_object) else {
        return defaults;
    };
    CuratorConfig {
        stale_after_days: number(section.get("staleAfterDays"), defaults.stale_after_days),
        archive_after_days: number(section.get("archiveAfterDays"), defaults.archive_after_days),
        every_hours: number(section.get("everyHours"), defaults.every_hours),
    }
}

pub fn run_curator_once(skills_dirs: &[PathBuf], config: CuratorConfig) -> CuratorResult {
    let primary = primary_skill_dir(skills_dirs);
    prune_skills(
        &primary,
        &CuratorOptions {
            stale_after_days: Some(config.stale_after_days),
            archive_after_days: Some(config.archive_after_days),
            now: None,
        },
    )
}

pub struct CuratorWiring {
    config: CuratorConfig,
    skills_dirs: Vec<PathBuf>,
    stopped: Arc<AtomicBool>,
}

impl CuratorWiring {
    pub fn new(config: CuratorConfig, skills_dirs: Vec<PathBuf>) -> Self {
        CuratorWiring {
            config,
            skills_dirs,
            stopped: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn run_curator(&self) -> CuratorResult {
        run_curator_once(&self.skills_dirs, self.config)
    }

    /// Runs immediately and then every `max(1, every_hours)` hours until stopped.
    pub fn start(self: &Arc<Self>) {
        let _ = self.run_curator();
        let interval =
            std::time::Duration::from_secs_f64(self.config.every_hours.max(1.0) * 3600.0);
        let wiring = Arc::clone(self);
        let stopped = self.stopped.clone();
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(interval);
            ticker.tick().await;
            loop {
                ticker.tick().await;
                if stopped.load(Ordering::SeqCst) {
                    break;
                }
                let wiring = Arc::clone(&wiring);
                let _handle = tokio::task::spawn_blocking(move || wire_curator(&wiring));
            }
        });
    }

    pub fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
    }
}

fn wire_curator(wiring: &CuratorWiring) {
    let _ = wiring.run_curator();
}

/// Creates the curator wiring from raw config and the resolved skills folders.
pub fn start_curator(raw_config: &Value, skills_dirs: &[PathBuf]) -> Arc<CuratorWiring> {
    let wiring = Arc::new(CuratorWiring::new(
        curator_config(raw_config),
        skills_dirs.to_vec(),
    ));
    wiring.start();
    wiring
}
