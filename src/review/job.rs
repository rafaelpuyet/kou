// One queued review job: assemble evidence, call the injected generator, persist and report.
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

use crate::memory::ActivityReportOptions;
use crate::memory::loader::{MemoryOptions, memory_dir_for};
use crate::session::TranscriptMessage;

use super::config::{REVIEW_JOURNAL_LIMIT, REVIEW_REPORT_LIMIT, REVIEW_SUMMARY_LIMIT};
use super::persistence;
use super::self_review::{
    ReceiptMap, build_reviewer_system, extract_review_journal, review_messages,
};
use super::service::{ReviewDeps, ReviewRequest, loaded_snapshot};
use super::tracker::{ReviewTracker, lock_mutex};
use super::transcript::{ReviewTranscript, redact};

pub(super) struct ReviewInner {
    pub(super) deps: ReviewDeps,
    pub(super) completed: Mutex<HashMap<String, String>>,
    memory_opts: MemoryOptions,
    target_roots: Vec<PathBuf>,
    review_memory_dir: PathBuf,
}

fn clip(text: &str, limit: usize) -> String {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= limit {
        return text.to_owned();
    }
    let take = limit.saturating_sub(1);
    format!("{}…", chars[..take].iter().collect::<String>())
}

fn is_cancel_error(message: &str) -> bool {
    let lower = message.to_lowercase();
    lower.contains("cancel") || lower.contains("abort") || lower.contains("interrump")
}

impl ReviewInner {
    pub(super) fn new(deps: ReviewDeps) -> Self {
        let memory_opts = MemoryOptions {
            memory_dir: (!deps.memory_dir.trim().is_empty()).then(|| deps.memory_dir.clone()),
        };
        let mut target_roots = vec![deps.data_dir.clone()];
        target_roots.extend(deps.skills_dirs.iter().cloned());
        let review_memory_dir = memory_dir_for(&deps.data_dir, &memory_opts);
        ReviewInner {
            deps,
            completed: Mutex::new(HashMap::new()),
            memory_opts,
            target_roots,
            review_memory_dir,
        }
    }

    pub(super) async fn run_job(
        &self,
        session_id: String,
        last_id: i64,
        reason: String,
        fallback: Vec<TranscriptMessage>,
        cancelled: Option<Arc<std::sync::atomic::AtomicBool>>,
    ) {
        let data_dir = &self.deps.data_dir;
        let snapshot = if let Some(loader) = &self.deps.load_transcript {
            match loaded_snapshot(loader, data_dir, &session_id) {
                Ok(rows) => rows,
                Err(error) => {
                    if !is_cancel_error(&error) {
                        self.deps
                            .sink
                            .log(&format!("[review] background error: {error}"));
                    }
                    return;
                }
            }
        } else if last_id == 0 {
            fallback
        } else {
            persistence::review_window(data_dir, &session_id, last_id)
        };
        if snapshot.is_empty() {
            return;
        }
        let Some(resolve_model) = &self.deps.resolve_model else {
            return;
        };
        let chosen = resolve_model(Some(&session_id));
        let model = chosen.model.trim().to_owned();
        if model.is_empty() || chosen.error.is_some() {
            return;
        }
        let completion_key = (last_id == 0).then(|| {
            let encoded = serde_json::to_string(&(&session_id, &snapshot)).unwrap_or_default();
            crate::memory::sha256_hex(&encoded)
        });
        if let Some(key) = &completion_key
            && lock_mutex(&self.completed).get(&session_id) == Some(key)
        {
            return;
        }
        let skills_strings: Vec<String> = self
            .deps
            .skills_dirs
            .iter()
            .map(|path| path.to_string_lossy().into_owned())
            .collect();
        let system_review =
            build_reviewer_system(&self.review_memory_dir.to_string_lossy(), &skills_strings);
        let receipts = if last_id != 0 {
            persistence::read_receipts(data_dir, &session_id, last_id)
        } else {
            ReceiptMap::new()
        };
        let transcript = ReviewTranscript::new(
            data_dir.clone(),
            Some(session_id.clone()),
            model.clone(),
            reason.clone(),
        );
        let tracker = ReviewTracker::new(
            data_dir.clone(),
            session_id.clone(),
            last_id,
            self.target_roots.clone(),
            receipts,
            transcript,
        );
        let request = ReviewRequest {
            session_id: session_id.clone(),
            model: model.clone(),
            fallback: chosen
                .fallback
                .as_deref()
                .map(str::trim)
                .filter(|fallback| !fallback.is_empty())
                .map(str::to_owned),
            context_window: chosen.context_window,
            system: system_review,
            messages: review_messages(&snapshot),
            snapshot: snapshot.clone(),
            tracker: tracker.clone(),
            cancelled: cancelled.clone(),
        };
        let aborted = cancelled
            .as_ref()
            .is_some_and(|flag| flag.load(Ordering::SeqCst));
        let result = if aborted {
            Err("[review] cancelled".to_owned())
        } else {
            (self.deps.generator)(request).await
        };
        let mut failed = false;
        let mut report = String::new();
        let mut journal_account = String::new();
        match result {
            Ok(text) => {
                if last_id != 0 {
                    persistence::mark_completed(data_dir, &session_id, last_id);
                } else if let Some(key) = completion_key {
                    lock_mutex(&self.completed).insert(session_id.clone(), key);
                }
                let parsed = extract_review_journal(&text);
                report = parsed.report;
                journal_account = parsed.journal;
            }
            Err(message) => {
                failed = true;
                if !is_cancel_error(&message) {
                    self.deps
                        .sink
                        .log(&format!("[review] background error: {message}"));
                }
            }
        }
        let confirmed = tracker.writes();
        let write_line = if confirmed.is_empty() {
            String::new()
        } else {
            redact(&format!("Confirmed writes: {}", confirmed.join("; ")))
        };
        let rationale = redact(&report);
        let room = if write_line.is_empty() {
            REVIEW_REPORT_LIMIT
        } else {
            REVIEW_REPORT_LIMIT.saturating_sub(write_line.chars().count() + 2)
        };
        let body = [
            if room > 0 {
                clip(&rationale, room)
            } else {
                String::new()
            },
            write_line,
        ]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
        let display = clip(&body, REVIEW_SUMMARY_LIMIT);
        if !failed {
            let suffix = if display.is_empty() {
                String::new()
            } else {
                format!(": {display}")
            };
            self.deps.sink.log(&format!(
                "[review] self-improvement ran ({reason}, {} messages){suffix}",
                snapshot.len()
            ));
        }
        let live = persistence::live_session(data_dir, &session_id);
        let date = crate::config::clock::local_dmy_now();
        if live && !journal_account.is_empty() {
            let span = if last_id > 0 {
                last_id.to_string()
            } else {
                let encoded = serde_json::to_string(&snapshot).unwrap_or_default();
                crate::memory::sha256_hex(&encoded)
                    .chars()
                    .take(16)
                    .collect()
            };
            let entry_key = format!("review-journal:{session_id}:{span}");
            let journal_body = format!(
                "[self-review] {}",
                redact(&clip(&journal_account, REVIEW_JOURNAL_LIMIT))
            );
            let result = self.deps.sink.append_activity(
                data_dir,
                &date,
                &journal_body,
                Some(&self.memory_opts),
                Some(&entry_key),
                ActivityReportOptions {
                    session_id: Some(session_id.clone()),
                    source: Some("self-review".to_owned()),
                    ..ActivityReportOptions::default()
                },
            );
            if let Err(error) = result {
                self.deps
                    .sink
                    .log(&format!("[review] journal account failed: {error}"));
            }
        }
        if live && !body.is_empty() {
            let report_body = format!("[review] {}", clip(&body, REVIEW_REPORT_LIMIT));
            let result = self.deps.sink.append_activity(
                data_dir,
                &date,
                &report_body,
                Some(&self.memory_opts),
                None,
                ActivityReportOptions {
                    session_id: Some(session_id.clone()),
                    source: Some("self-review".to_owned()),
                    ..ActivityReportOptions::default()
                },
            );
            if let Err(error) = result {
                self.deps
                    .sink
                    .log(&format!("[review] activity report failed: {error}"));
            }
        }
        if !failed && let Some(run_curator) = &self.deps.run_curator {
            run_curator();
        }
    }
}
