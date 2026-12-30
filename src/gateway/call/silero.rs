//! Silero VAD detector over the model that ships with the server.
use super::live_hearing::SpeechModel;
use super::live_types::{DetectorFactory, EnergyDetectorFactory};
use kou_local_runtime::vad::SpeechModel as _;
use kou_local_runtime::vad::onnx::SileroVad;

pub struct SileroDetectorFactory;

struct SileroSpeech(SileroVad);

impl SpeechModel for SileroSpeech {
    fn speech_probability(&mut self, frame: &[f32]) -> f32 {
        self.0.speech_probability(frame).unwrap_or(0.0)
    }

    fn reset(&mut self) {
        self.0.reset();
    }
}

impl DetectorFactory for SileroDetectorFactory {
    fn create(&self) -> Box<dyn SpeechModel + Send> {
        match SileroVad::load() {
            Ok(vad) => Box::new(SileroSpeech(vad)),
            Err(error) => {
                crate::util::logger::warn(format!("[call] silero vad failed: {error}"));
                EnergyDetectorFactory::default().create()
            }
        }
    }
}
