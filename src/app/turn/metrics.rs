//! Append-only turn metrics (`metrics.jsonl`), one line per finished chat or call turn.
use std::fs::OpenOptions;
use std::io::Write;
use std::path::Path;

use serde_json::{Value, json};

use crate::llm::messages::ChatMessage;
use crate::session::TranscriptRole;
use crate::tools::send_message::is_silent_text;

use super::engine::TurnReport;

#[derive(Default)]
struct Counts {
    steps: usize,
    tool_calls: usize,
    bubbles: usize,
}

fn count(report: &TurnReport) -> Counts {
    let mut counts = Counts::default();
    for row in &report.transcript_rows {
        if row.role != TranscriptRole::Assistant {
            continue;
        }
        counts.steps += 1;
        let Some(Ok(ChatMessage::Assistant {
            tool_calls: Some(calls),
            ..
        })) = row.raw.as_deref().map(serde_json::from_str)
        else {
            continue;
        };
        counts.tool_calls += calls.len();
        for call in calls
            .iter()
            .filter(|call| call.function.name == "send_message")
        {
            let args: Value = serde_json::from_str(&call.function.arguments).unwrap_or_default();
            counts.bubbles += match args["bubbles"].as_array() {
                Some(bubbles) => bubbles
                    .iter()
                    .filter(|bubble| !bubble["text"].as_str().is_some_and(is_silent_text))
                    .count(),
                None => usize::from(
                    args["text"]
                        .as_str()
                        .is_some_and(|text| !is_silent_text(text)),
                ),
            };
        }
    }
    counts
}

pub(crate) fn write_report(
    data_dir: &Path,
    turn_id: &str,
    times: (&str, &str),
    channel: &str,
    report: &TurnReport,
    reason: &str,
) {
    let mut counts = count(report);
    let delivered = reason == "delivered" && counts.bubbles > 0;
    let reason = match reason {
        "delivered" if !delivered => "silent",
        other => other,
    };
    if reason == "failed" {
        counts.bubbles = 0;
    }
    append(
        data_dir,
        turn_id,
        times,
        channel,
        &report.chosen.model,
        &counts,
        delivered,
        reason,
    );
}

pub(crate) fn write_failure(
    data_dir: &Path,
    turn_id: &str,
    times: (&str, &str),
    channel: &str,
    reason: &str,
) {
    append(
        data_dir,
        turn_id,
        times,
        channel,
        "",
        &Counts::default(),
        false,
        reason,
    );
}

#[allow(clippy::too_many_arguments)]
fn append(
    data_dir: &Path,
    turn_id: &str,
    (started_at, ended_at): (&str, &str),
    channel: &str,
    model: &str,
    counts: &Counts,
    delivered: bool,
    reason: &str,
) {
    let line = json!({
        "turnId": turn_id,
        "at": ended_at,
        "channel": channel,
        "user": "owner",
        "startedAt": started_at,
        "endedAt": ended_at,
        "steps": counts.steps,
        "toolCalls": counts.tool_calls,
        "bubbles": counts.bubbles,
        "delivered": delivered,
        "reason": reason,
        "model": model,
    });
    let path = data_dir.join("metrics.jsonl");
    let written = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .and_then(|mut file| writeln!(file, "{line}"));
    if written.is_err() {
        crate::util::logger::warn("[metrics] could not append turn record");
    }
}
