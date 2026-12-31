//! Confirms three positive 32 ms frames within five before aborting a turn.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GateDecision {
    Pending,
    Confirmed,
    Discarded,
}

#[derive(Debug, Clone, Default)]
pub struct SpeechGate {
    window: Vec<bool>,
    age: u8,
    pending: bool,
}

impl SpeechGate {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn frame(&mut self, positive: bool) -> Option<GateDecision> {
        self.window.push(positive);
        if self.window.len() > 5 {
            self.window.remove(0);
        }
        if positive && self.window.iter().filter(|value| **value).count() >= 3 {
            self.reset();
            return Some(GateDecision::Confirmed);
        }
        if !self.pending && positive {
            self.age = 1;
            self.pending = true;
            return Some(GateDecision::Pending);
        }
        if self.pending {
            self.age = self.age.saturating_add(1);
            if self.age == 5 {
                self.pending = false;
                self.age = 0;
                return Some(GateDecision::Discarded);
            }
        }
        None
    }

    pub fn is_pending(&self) -> bool {
        self.pending
    }

    pub fn reset(&mut self) {
        self.pending = false;
        self.age = 0;
        self.window.clear();
    }
}
