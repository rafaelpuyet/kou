//! Runtime state shared by the app subsystems, restored from the live settings files.
use std::path::Path;

use crate::config::Config;
use serde_json::Value;

use super::settings::store::{
    SearchChoice, SttChoice, VoiceChoice, read_search_choice, read_stt_choice, read_tuning_choice,
    read_voice_choice,
};

#[derive(Debug, Clone, PartialEq)]
pub struct AppState {
    /// Cached provider catalog and the instant it was fetched (milliseconds).
    pub catalog_cache: Option<(i64, Value)>,
    pub compaction_threshold: f64,
    pub voice_choice: VoiceChoice,
    pub stt_choice: SttChoice,
    pub search_choice: SearchChoice,
}

pub fn create_app_state(config: &Config, data_dir: &Path) -> AppState {
    let tuning = read_tuning_choice(data_dir);
    AppState {
        catalog_cache: None,
        compaction_threshold: tuning
            .compaction_threshold
            .unwrap_or(config.compaction_threshold),
        voice_choice: read_voice_choice(data_dir),
        stt_choice: read_stt_choice(data_dir),
        search_choice: read_search_choice(data_dir),
    }
}
