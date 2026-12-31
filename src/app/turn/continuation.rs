//! Turn continuation and wrap-up bounds, plus the instructions injected between attempts.

pub const MAX_CONTINUATIONS: usize = 10;

pub const RETRY_CONTINUE_INSTRUCTION: &str = "A previous attempt of this turn was cut off by the \
model service. Everything already delivered and done is in the conversation above: continue from \
where it stopped, and do not send a message the person already received.";

pub const RETRY_WORKER_INSTRUCTION: &str =
    "Continue from the previous attempt's work and return your final result to the parent agent.";

const NO_CAP_WORDS: [&str; 7] = [
    "none",
    "null",
    "unlimited",
    "infinite",
    "infinity",
    "inf",
    "∞",
];

/// Continuation rounds per turn; `KOU_MAX_CONTINUATIONS` overrides the default.
pub fn resolve_max_continuations(overrides: impl Fn(&str) -> Option<String>) -> usize {
    let raw = overrides("KOU_MAX_CONTINUATIONS")
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    if raw.is_empty() {
        return MAX_CONTINUATIONS;
    }
    if NO_CAP_WORDS.contains(&raw.as_str()) || raw == "0" || raw == "-1" {
        return usize::MAX;
    }
    match raw.parse::<usize>() {
        Ok(value) if value > 0 => value,
        _ => MAX_CONTINUATIONS,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ContinuationBudget {
    pub used: usize,
    pub max: usize,
}

impl ContinuationBudget {
    pub fn new(max: usize) -> Self {
        ContinuationBudget { used: 0, max }
    }
}
