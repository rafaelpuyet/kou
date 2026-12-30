//! Pure frame state machine for the streaming speech detector.
//! Thresholds 0.65/0.45, 25 redemption frames, 20 pre-speech pad frames, minimum 3 speech frames.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VadMessage {
    SpeechStart,
    SpeechEnd,
    VadMisfire,
}

#[derive(Debug, Clone)]
struct BufferedFrame {
    samples: Vec<f32>,
    is_speech: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FrameOptions {
    pub positive_threshold_milli: u16,
    pub negative_threshold_milli: u16,
    pub redemption_frames: usize,
    pub pre_speech_pad_frames: usize,
    pub min_speech_frames: usize,
}

impl Default for FrameOptions {
    fn default() -> Self {
        Self {
            positive_threshold_milli: 650,
            negative_threshold_milli: 450,
            redemption_frames: 25,
            pre_speech_pad_frames: 20,
            min_speech_frames: 3,
        }
    }
}

impl FrameOptions {
    fn positive_threshold(&self) -> f32 {
        self.positive_threshold_milli as f32 / 1000.0
    }

    fn negative_threshold(&self) -> f32 {
        self.negative_threshold_milli as f32 / 1000.0
    }
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct SegmentOutcome {
    pub message: Option<VadMessage>,
    pub audio: Vec<f32>,
}

#[derive(Debug, Clone)]
pub struct FrameProcessor {
    options: FrameOptions,
    speaking: bool,
    redemption_counter: usize,
    audio_buffer: Vec<BufferedFrame>,
}

impl Default for FrameProcessor {
    fn default() -> Self {
        Self::new(FrameOptions::default())
    }
}

impl FrameProcessor {
    pub fn new(options: FrameOptions) -> Self {
        Self {
            options,
            speaking: false,
            redemption_counter: 0,
            audio_buffer: Vec::new(),
        }
    }

    pub fn is_speaking(&self) -> bool {
        self.speaking
    }

    pub fn reset(&mut self) {
        self.speaking = false;
        self.redemption_counter = 0;
        self.audio_buffer.clear();
    }

    pub fn process(&mut self, frame: &[f32], probability: f32) -> SegmentOutcome {
        let positive = probability >= self.options.positive_threshold();
        self.audio_buffer.push(BufferedFrame {
            samples: frame.to_vec(),
            is_speech: positive,
        });
        if positive && self.redemption_counter > 0 {
            self.redemption_counter = 0;
        }
        if positive && !self.speaking {
            self.speaking = true;
            return SegmentOutcome {
                message: Some(VadMessage::SpeechStart),
                audio: Vec::new(),
            };
        }
        if probability < self.options.negative_threshold() && self.speaking {
            self.redemption_counter += 1;
            if self.redemption_counter >= self.options.redemption_frames {
                self.redemption_counter = 0;
                self.speaking = false;
                let buffer = std::mem::take(&mut self.audio_buffer);
                let speech_frames = buffer.iter().filter(|item| item.is_speech).count();
                if speech_frames >= self.options.min_speech_frames {
                    return SegmentOutcome {
                        message: Some(VadMessage::SpeechEnd),
                        audio: concat_frames(&buffer),
                    };
                }
                return SegmentOutcome {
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
        SegmentOutcome::default()
    }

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
