use super::{SpeechModel, VAD_FRAME_SAMPLES, VadError};
use crate::onnx::{build_embedded_session, has_input, output_f32};
use ort::session::Session;
use ort::value::Tensor;

const MODEL: &[u8] = include_bytes!("../../assets/silero_vad.onnx");
const SAMPLE_RATE_TENSOR: i64 = 16_000;
/// Legacy interface: recurrent state `h`/`c` of shape `[2, 1, 64]` f32.
const LEGACY_STATE_SHAPE: [usize; 3] = [2, 1, 64];
/// Current interface: one `state` of shape `[2, 1, 128]` f32.
const V5_STATE_SHAPE: [usize; 3] = [2, 1, 128];
/// The current model expects the last 64 samples of the previous frame before the 512-sample
/// frame, mirroring the upstream streaming wrapper.
const V5_CONTEXT_SAMPLES: usize = 64;

enum SileroState {
    Legacy { h: Vec<f32>, c: Vec<f32> },
    V5 { state: Vec<f32>, context: Vec<f32> },
}

/// Silero VAD over a 512-sample 16 kHz frame. Supports both published graph contracts:
/// legacy `input` + `h`/`c` `[2, 1, 64]` + scalar `sr` → `output`, `hn`, `cn`, and current
/// `input` (with 64 samples of context before the frame) + `state` `[2, 1, 128]` + `sr` →
/// `output`, `stateN`.
pub struct SileroVad {
    session: Session,
    state: SileroState,
}

fn zeros(shape: [usize; 3]) -> Vec<f32> {
    vec![0.0; shape[0] * shape[1] * shape[2]]
}

impl SileroVad {
    /// Loads the model that ships with the server.
    pub fn load() -> Result<Self, VadError> {
        let session = build_embedded_session(MODEL).map_err(VadError::Load)?;
        let state = if has_input(&session, "state") {
            SileroState::V5 {
                state: zeros(V5_STATE_SHAPE),
                context: vec![0.0; V5_CONTEXT_SAMPLES],
            }
        } else if has_input(&session, "h") && has_input(&session, "c") {
            SileroState::Legacy {
                h: zeros(LEGACY_STATE_SHAPE),
                c: zeros(LEGACY_STATE_SHAPE),
            }
        } else {
            return Err(VadError::Load(
                "unsupported Silero VAD graph inputs".to_string(),
            ));
        };
        Ok(Self { session, state })
    }

    fn infer(&mut self, frame: &[f32]) -> Result<f32, VadError> {
        if frame.len() != VAD_FRAME_SAMPLES {
            return Err(VadError::FrameSize {
                expected: VAD_FRAME_SAMPLES,
                actual: frame.len(),
            });
        }
        let sr = Tensor::from_array((Vec::<usize>::new(), vec![SAMPLE_RATE_TENSOR]))
            .map_err(|err| VadError::Inference(err.to_string()))?;
        match &mut self.state {
            SileroState::Legacy { h, c } => {
                let input = Tensor::from_array(([1usize, VAD_FRAME_SAMPLES], frame.to_vec()))
                    .map_err(|err| VadError::Inference(err.to_string()))?;
                let h_tensor = Tensor::from_array((LEGACY_STATE_SHAPE, h.clone()))
                    .map_err(|err| VadError::Inference(err.to_string()))?;
                let c_tensor = Tensor::from_array((LEGACY_STATE_SHAPE, c.clone()))
                    .map_err(|err| VadError::Inference(err.to_string()))?;
                let outputs = self
                    .session
                    .run(ort::inputs![
                        "input" => input,
                        "h" => h_tensor,
                        "c" => c_tensor,
                        "sr" => sr,
                    ])
                    .map_err(|err| VadError::Inference(err.to_string()))?;
                let (_, hn) = output_f32(&outputs, "hn").map_err(VadError::Inference)?;
                let (_, cn) = output_f32(&outputs, "cn").map_err(VadError::Inference)?;
                *h = hn.to_vec();
                *c = cn.to_vec();
                let (_, output) = output_f32(&outputs, "output").map_err(VadError::Inference)?;
                Ok(output.first().copied().unwrap_or(0.0))
            }
            SileroState::V5 { state, context } => {
                let mut window = Vec::with_capacity(V5_CONTEXT_SAMPLES + VAD_FRAME_SAMPLES);
                window.extend_from_slice(context);
                window.extend_from_slice(frame);
                let input = Tensor::from_array(([1usize, window.len()], window.clone()))
                    .map_err(|err| VadError::Inference(err.to_string()))?;
                let state_tensor = Tensor::from_array((V5_STATE_SHAPE, state.clone()))
                    .map_err(|err| VadError::Inference(err.to_string()))?;
                let outputs = self
                    .session
                    .run(ort::inputs![
                        "input" => input,
                        "state" => state_tensor,
                        "sr" => sr,
                    ])
                    .map_err(|err| VadError::Inference(err.to_string()))?;
                let (_, next_state) =
                    output_f32(&outputs, "stateN").map_err(VadError::Inference)?;
                if next_state.len() != state.len() {
                    return Err(VadError::Inference(format!(
                        "stateN has {} values, expected {}",
                        next_state.len(),
                        state.len()
                    )));
                }
                state.copy_from_slice(next_state);
                context.copy_from_slice(&window[window.len() - V5_CONTEXT_SAMPLES..]);
                let (_, output) = output_f32(&outputs, "output").map_err(VadError::Inference)?;
                Ok(output.first().copied().unwrap_or(0.0))
            }
        }
    }
}

impl SpeechModel for SileroVad {
    fn speech_probability(&mut self, frame: &[f32]) -> Result<f32, VadError> {
        self.infer(frame)
    }

    fn reset(&mut self) {
        match &mut self.state {
            SileroState::Legacy { h, c } => {
                h.fill(0.0);
                c.fill(0.0);
            }
            SileroState::V5 { state, context } => {
                state.fill(0.0);
                context.fill(0.0);
            }
        }
    }
}
