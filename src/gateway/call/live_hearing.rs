//! Finds where each utterance starts and ends in the microphone audio of one call.
use std::time::{Duration, Instant};

use super::live_audio::{
    PENDING_MIC_BYTES, SPEECH_THRESHOLD, VAD_FRAME_BYTES, float_to_pcm16, pcm_to_float32,
};
use super::speech_gate::{GateDecision, SpeechGate};
use super::vad::{FrameProcessor, SegmentOutcome, VadMessage};

const MAX_SPEECH: Duration = Duration::from_millis(30_000);
/// A muted or stalled microphone may stop delivering frames.
const PENDING_LIMIT: Duration = Duration::from_millis(350);

pub trait SpeechModel {
    fn speech_probability(&mut self, frame: &[f32]) -> f32;
    fn reset(&mut self);
}

#[derive(Debug, Clone, PartialEq)]
pub enum HearingEvent {
    Pending,
    Start,
    End(Vec<u8>),
    Discarded,
}

pub struct Hearing {
    speaking: bool,
    started_at: Instant,
    gate: SpeechGate,
    guard: Option<Instant>,
    buffered: Vec<u8>,
    closed: bool,
    processor: FrameProcessor,
    model: Box<dyn SpeechModel + Send>,
}

impl Hearing {
    pub fn new(model: Box<dyn SpeechModel + Send>) -> Self {
        Hearing {
            speaking: false,
            started_at: Instant::now(),
            gate: SpeechGate::new(),
            guard: None,
            buffered: Vec::new(),
            closed: false,
            processor: FrameProcessor::default(),
            model,
        }
    }

    pub fn is_speaking(&self) -> bool {
        self.speaking
    }

    pub fn feed(&mut self, bytes: &[u8], events: &mut Vec<HearingEvent>) {
        self.buffered.extend_from_slice(bytes);
        while self.buffered.len() >= VAD_FRAME_BYTES {
            let frame: Vec<u8> = self.buffered.drain(..VAD_FRAME_BYTES).collect();
            let samples = pcm_to_float32(&frame);
            self.frame(&samples, events);
        }
        if self.buffered.len() > PENDING_MIC_BYTES {
            let excess = self.buffered.len() - PENDING_MIC_BYTES;
            self.buffered.drain(..excess);
        }
    }

    /// No more speech is coming: ends the utterance after the audio already received.
    pub fn finish(&mut self, events: &mut Vec<HearingEvent>) {
        let remainder = self.buffered.len() % VAD_FRAME_BYTES;
        let pad = (VAD_FRAME_BYTES - remainder) % VAD_FRAME_BYTES;
        if pad > 0 {
            self.feed(&vec![0u8; pad], events);
        }
        if self.closed {
            return;
        }
        let segment = self.processor.end_segment();
        if self.gate.is_pending() {
            self.dismiss(events);
        }
        self.end_utterance(segment, events);
        self.model.reset();
    }

    /// Ends the utterance in progress and returns its audio.
    pub fn cut(&mut self) -> Vec<u8> {
        self.guard = None;
        self.gate.reset();
        self.speaking = false;
        let segment = self.processor.end_segment();
        self.model.reset();
        float_to_pcm16(&segment.audio)
    }

    pub fn close(&mut self) {
        self.closed = true;
        self.guard = None;
        self.gate.reset();
        self.processor.reset();
    }

    /// Dismisses a tentative start whose guard deadline passed.
    pub fn tick(&mut self, now: Instant, events: &mut Vec<HearingEvent>) {
        if self.guard.is_some_and(|deadline| now >= deadline) {
            self.dismiss(events);
        }
    }

    fn frame(&mut self, samples: &[f32], events: &mut Vec<HearingEvent>) {
        if self.closed {
            return;
        }
        let probability = self.model.speech_probability(samples);
        let result = self.processor.process(samples, probability);
        if !self.speaking {
            match self.gate.frame(probability >= SPEECH_THRESHOLD) {
                Some(GateDecision::Pending) => {
                    events.push(HearingEvent::Pending);
                    self.guard = Some(Instant::now() + PENDING_LIMIT);
                }
                Some(GateDecision::Confirmed) => {
                    self.guard = None;
                    self.speaking = true;
                    self.started_at = Instant::now();
                    events.push(HearingEvent::Start);
                }
                Some(GateDecision::Discarded) => self.dismiss(events),
                None => {}
            }
        }
        match result.message {
            Some(VadMessage::SpeechEnd) => {
                if !self.speaking && self.gate.is_pending() {
                    self.dismiss(events);
                }
                self.end_utterance(result, events);
                self.model.reset();
            }
            Some(VadMessage::VadMisfire) => {
                self.end_utterance(
                    SegmentOutcome {
                        message: Some(VadMessage::VadMisfire),
                        audio: Vec::new(),
                    },
                    events,
                );
                if self.gate.is_pending() {
                    self.dismiss(events);
                }
                self.model.reset();
            }
            Some(VadMessage::SpeechStart) | None => {}
        }
        if self.speaking && self.started_at.elapsed() > MAX_SPEECH {
            let segment = self.processor.end_segment();
            self.model.reset();
            self.end_utterance(segment, events);
        }
    }

    fn dismiss(&mut self, events: &mut Vec<HearingEvent>) {
        self.guard = None;
        if self.gate.is_pending() {
            self.gate.reset();
        }
        events.push(HearingEvent::Discarded);
    }

    fn end_utterance(&mut self, segment: SegmentOutcome, events: &mut Vec<HearingEvent>) {
        if !self.speaking {
            return;
        }
        self.speaking = false;
        events.push(HearingEvent::End(float_to_pcm16(&segment.audio)));
    }
}
