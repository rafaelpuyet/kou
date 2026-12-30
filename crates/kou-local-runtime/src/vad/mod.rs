pub mod audio;
#[cfg(feature = "onnx")]
pub mod onnx;

use thiserror::Error;

/// Call microphone format: 16-bit little-endian PCM, mono, 16 kHz.
pub const SAMPLE_RATE: usize = 16_000;
/// Silero works with 512 samples (32 ms) to respond fast without losing precision.
pub const VAD_FRAME_SAMPLES: usize = 512;
pub const VAD_FRAME_BYTES: usize = VAD_FRAME_SAMPLES * 2;
pub const SPEECH_THRESHOLD: f32 = 0.65;
pub const NEGATIVE_SPEECH_THRESHOLD: f32 = 0.45;
/// 800 ms of silence below the negative threshold closes an utterance.
pub const REDEMPTION_FRAMES: usize = 25;
/// Preserves 640 ms before the first speech frame.
pub const PRE_SPEECH_PAD_FRAMES: usize = 20;
pub const MIN_SPEECH_FRAMES: usize = 3;
pub const MAX_SPEECH_MS: u64 = 30_000;
/// Pending microphone audio kept while the VAD model is still loading or a sentence is buffered.
pub const PENDING_MIC_BYTES: usize = SAMPLE_RATE * 2 * 30;

#[derive(Debug, Error)]
pub enum VadError {
    #[error("ONNX backend is not enabled; build with the `onnx` feature")]
    BackendUnavailable,
    #[error("VAD frame must have {expected} samples, got {actual}")]
    FrameSize { expected: usize, actual: usize },
    #[error("VAD load failed: {0}")]
    Load(String),
    #[error("VAD inference failed: {0}")]
    Inference(String),
}

/// Silero speech probability model. Kept behind a trait so the state machine is testable
/// with synthetic probabilities and the real ONNX session stays behind the `onnx` feature.
pub trait SpeechModel {
    fn speech_probability(&mut self, frame: &[f32]) -> Result<f32, VadError>;
    fn reset(&mut self);
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VadMessage {
    SpeechStart,
    SpeechEnd,
    VadMisfire,
}

#[derive(Debug, Clone, PartialEq)]
pub struct FrameOptions {
    pub positive_threshold: f32,
    pub negative_threshold: f32,
    pub redemption_frames: usize,
    pub pre_speech_pad_frames: usize,
    pub frame_samples: usize,
    pub min_speech_frames: usize,
}

impl Default for FrameOptions {
    fn default() -> Self {
        Self {
            positive_threshold: SPEECH_THRESHOLD,
            negative_threshold: NEGATIVE_SPEECH_THRESHOLD,
            redemption_frames: REDEMPTION_FRAMES,
            pre_speech_pad_frames: PRE_SPEECH_PAD_FRAMES,
            frame_samples: VAD_FRAME_SAMPLES,
            min_speech_frames: MIN_SPEECH_FRAMES,
        }
    }
}

impl FrameOptions {
    pub fn frame_ms(&self) -> u64 {
        (self.frame_samples as u64 * 1000) / SAMPLE_RATE as u64
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct FrameOutcome {
    pub probability: f32,
    pub message: Option<VadMessage>,
    pub audio: Vec<f32>,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct SegmentOutcome {
    pub message: Option<VadMessage>,
    pub audio: Vec<f32>,
}

#[derive(Debug, Clone)]
struct BufferedFrame {
    samples: Vec<f32>,
    is_speech: bool,
}

/// Pure frame state machine: thresholds 0.65/0.45, 25 redemption frames, 20 pre-speech pad
/// frames, minimum 3 speech frames. Mirrors the streaming VAD processor used by the gateway.
#[derive(Debug, Clone)]
pub struct FrameProcessor {
    options: FrameOptions,
    speaking: bool,
    redemption_counter: usize,
    audio_buffer: Vec<BufferedFrame>,
    active: bool,
}

impl FrameProcessor {
    pub fn new(options: FrameOptions) -> Self {
        Self {
            options,
            speaking: false,
            redemption_counter: 0,
            audio_buffer: Vec::new(),
            active: true,
        }
    }

    pub fn options(&self) -> &FrameOptions {
        &self.options
    }

    pub fn is_speaking(&self) -> bool {
        self.speaking
    }

    pub fn is_active(&self) -> bool {
        self.active
    }

    pub fn resume(&mut self) {
        self.active = true;
    }

    /// Pauses the processor. With `submit_user_speech_on_pause` it returns the pending
    /// segment; otherwise it drops buffered audio and resets the machine.
    pub fn pause(&mut self, submit_user_speech_on_pause: bool) -> SegmentOutcome {
        self.active = false;
        if submit_user_speech_on_pause {
            self.end_segment()
        } else {
            self.reset();
            SegmentOutcome::default()
        }
    }

    pub fn reset(&mut self) {
        self.speaking = false;
        self.redemption_counter = 0;
        self.audio_buffer.clear();
    }

    /// Processes one frame with its speech probability. The caller resets the model state
    /// whenever a segment ends (`SpeechEnd` or `VadMisfire`).
    pub fn process(&mut self, frame: &[f32], probability: f32) -> FrameOutcome {
        if !self.active {
            return FrameOutcome {
                probability,
                message: None,
                audio: Vec::new(),
            };
        }
        let is_speech = probability >= self.options.positive_threshold;
        self.audio_buffer.push(BufferedFrame {
            samples: frame.to_vec(),
            is_speech,
        });
        if probability >= self.options.positive_threshold && self.redemption_counter > 0 {
            self.redemption_counter = 0;
        }
        if probability >= self.options.positive_threshold && !self.speaking {
            self.speaking = true;
            return FrameOutcome {
                probability,
                message: Some(VadMessage::SpeechStart),
                audio: Vec::new(),
            };
        }
        if probability < self.options.negative_threshold && self.speaking {
            self.redemption_counter += 1;
            if self.redemption_counter >= self.options.redemption_frames {
                self.redemption_counter = 0;
                self.speaking = false;
                let buffer = std::mem::take(&mut self.audio_buffer);
                let speech_frames = buffer.iter().filter(|item| item.is_speech).count();
                if speech_frames >= self.options.min_speech_frames {
                    return FrameOutcome {
                        probability,
                        message: Some(VadMessage::SpeechEnd),
                        audio: concat_frames(&buffer),
                    };
                }
                return FrameOutcome {
                    probability,
                    message: Some(VadMessage::VadMisfire),
                    audio: Vec::new(),
                };
            }
        }
        if !self.speaking {
            while self.audio_buffer.len() > self.options.pre_speech_pad_frames {
                self.audio_buffer.remove(0);
            }
        }
        FrameOutcome {
            probability,
            message: None,
            audio: Vec::new(),
        }
    }

    /// Flushes the buffered utterance and resets the machine. A confirmed utterance with at
    /// least `min_speech_frames` speech frames ends as `SpeechEnd`; otherwise as `VadMisfire`.
    pub fn end_segment(&mut self) -> SegmentOutcome {
        let buffer = std::mem::take(&mut self.audio_buffer);
        let was_speaking = self.speaking;
        self.reset();
        if !was_speaking {
            return SegmentOutcome::default();
        }
        let speech_frames = buffer.iter().filter(|item| item.is_speech).count();
        if speech_frames >= self.options.min_speech_frames {
            SegmentOutcome {
                message: Some(VadMessage::SpeechEnd),
                audio: concat_frames(&buffer),
            }
        } else {
            SegmentOutcome {
                message: Some(VadMessage::VadMisfire),
                audio: Vec::new(),
            }
        }
    }
}

fn concat_frames(frames: &[BufferedFrame]) -> Vec<f32> {
    let total: usize = frames.iter().map(|item| item.samples.len()).sum();
    let mut out = Vec::with_capacity(total);
    for item in frames {
        out.extend_from_slice(&item.samples);
    }
    out
}

#[derive(Debug, Clone, PartialEq)]
pub struct VadConfig {
    pub frame: FrameOptions,
    pub max_speech_ms: u64,
}

impl Default for VadConfig {
    fn default() -> Self {
        Self {
            frame: FrameOptions::default(),
            max_speech_ms: MAX_SPEECH_MS,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct VadEvent {
    pub message: VadMessage,
    pub audio: Vec<f32>,
    pub start_ms: u64,
    pub end_ms: u64,
}

/// What one frame produced and whether the speech model state must be reset.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct VadStep {
    pub events: Vec<VadEvent>,
    pub reset_model: bool,
}

/// Streaming detector over fixed frames: the frame state machine plus the 30 s utterance cap.
/// Timestamps follow the baseline: frame `i` spans `[i * frameMs, (i + 1) * frameMs)`.
#[derive(Debug, Clone)]
pub struct VadDetector {
    processor: FrameProcessor,
    config: VadConfig,
    frame_index: u64,
    speech_start_ms: u64,
    speaking_since_frame: Option<u64>,
}

impl Default for VadDetector {
    fn default() -> Self {
        Self::new(VadConfig::default())
    }
}

impl VadDetector {
    pub fn new(config: VadConfig) -> Self {
        Self {
            processor: FrameProcessor::new(config.frame.clone()),
            config,
            frame_index: 0,
            speech_start_ms: 0,
            speaking_since_frame: None,
        }
    }

    pub fn frame_index(&self) -> u64 {
        self.frame_index
    }

    pub fn is_speaking(&self) -> bool {
        self.processor.is_speaking()
    }

    /// Feeds one frame with a precomputed speech probability. Pure: no model is touched.
    pub fn feed_probability(&mut self, frame: &[f32], probability: f32) -> VadStep {
        let frame_ms = self.config.frame.frame_ms();
        let frame_start = self.frame_index * frame_ms;
        let frame_end = (self.frame_index + 1) * frame_ms;
        let mut events = Vec::new();
        let mut reset_model = false;
        let outcome = self.processor.process(frame, probability);
        match outcome.message {
            Some(VadMessage::SpeechStart) => {
                self.speech_start_ms = frame_start;
                self.speaking_since_frame = Some(self.frame_index);
                events.push(VadEvent {
                    message: VadMessage::SpeechStart,
                    audio: Vec::new(),
                    start_ms: frame_start,
                    end_ms: frame_start,
                });
            }
            Some(VadMessage::SpeechEnd) => {
                events.push(VadEvent {
                    message: VadMessage::SpeechEnd,
                    audio: outcome.audio,
                    start_ms: self.speech_start_ms,
                    end_ms: frame_end,
                });
                self.speaking_since_frame = None;
                reset_model = true;
            }
            Some(VadMessage::VadMisfire) => {
                events.push(VadEvent {
                    message: VadMessage::VadMisfire,
                    audio: Vec::new(),
                    start_ms: self.speech_start_ms,
                    end_ms: frame_end,
                });
                self.speaking_since_frame = None;
                reset_model = true;
            }
            None => {}
        }
        if let Some(start_frame) = self.speaking_since_frame {
            let elapsed_ms = (self.frame_index + 1 - start_frame) * frame_ms;
            if elapsed_ms > self.config.max_speech_ms {
                let segment = self.processor.end_segment();
                match segment.message {
                    Some(VadMessage::SpeechEnd) => events.push(VadEvent {
                        message: VadMessage::SpeechEnd,
                        audio: segment.audio,
                        start_ms: self.speech_start_ms,
                        end_ms: frame_end,
                    }),
                    Some(VadMessage::VadMisfire) => events.push(VadEvent {
                        message: VadMessage::VadMisfire,
                        audio: Vec::new(),
                        start_ms: self.speech_start_ms,
                        end_ms: frame_end,
                    }),
                    _ => {}
                }
                self.speaking_since_frame = None;
                reset_model = true;
            }
        }
        self.frame_index += 1;
        VadStep {
            events,
            reset_model,
        }
    }

    /// Runs the Silero model for one frame, updates the machine and resets the model state
    /// whenever the frame machine closed a segment.
    pub fn process_frame(
        &mut self,
        model: &mut dyn SpeechModel,
        frame: &[f32],
    ) -> Result<VadStep, VadError> {
        let probability = model.speech_probability(frame)?;
        let step = self.feed_probability(frame, probability);
        if step.reset_model {
            model.reset();
        }
        Ok(step)
    }

    /// No more audio is coming: closes the open utterance. Like the streaming VAD runner,
    /// only a confirmed `SpeechEnd` is emitted; the model state is always reset.
    pub fn finish(&mut self) -> VadStep {
        let frame_ms = self.config.frame.frame_ms();
        let end_ms = self.frame_index * frame_ms;
        let segment = self.processor.end_segment();
        self.speaking_since_frame = None;
        let mut events = Vec::new();
        if segment.message == Some(VadMessage::SpeechEnd) {
            events.push(VadEvent {
                message: VadMessage::SpeechEnd,
                audio: segment.audio,
                start_ms: self.speech_start_ms,
                end_ms,
            });
        }
        VadStep {
            events,
            reset_model: true,
        }
    }
}
