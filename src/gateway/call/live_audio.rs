//! PCM helpers, WAV wrapping, utterance clips and voice phase timeouts.
use super::live_types::CallTranscriber;
use crate::gateway::devices::now_ms;

pub const SAMPLE_RATE: u32 = 16_000;
pub const VAD_FRAME_SAMPLES: usize = 512;
pub const VAD_FRAME_BYTES: usize = VAD_FRAME_SAMPLES * 2;
pub const SPEECH_THRESHOLD: f32 = 0.65;
pub const PENDING_MIC_BYTES: usize = SAMPLE_RATE as usize * 2 * 30;
const MIN_CLIP_BYTES: usize = (SAMPLE_RATE as usize * 2) / 4;

pub fn pcm_to_float32(pcm: &[u8]) -> Vec<f32> {
    let samples = pcm.len() / 2;
    let mut out = Vec::with_capacity(samples);
    for index in 0..samples {
        let value = i16::from_le_bytes([pcm[index * 2], pcm[index * 2 + 1]]);
        out.push(value as f32 / 32768.0);
    }
    out
}

pub fn float_to_pcm16(audio: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(audio.len() * 2);
    for sample in audio {
        let value = sample.clamp(-1.0, 1.0);
        let pcm = js_round(value as f64 * 32767.0);
        out.extend_from_slice(&(pcm as i16).to_le_bytes());
    }
    out
}

pub fn js_round(value: f64) -> i64 {
    (value + 0.5).floor() as i64
}

pub fn wav(pcm: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(44 + pcm.len());
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&((36 + pcm.len()) as u32).to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&SAMPLE_RATE.to_le_bytes());
    out.extend_from_slice(&(SAMPLE_RATE * 2).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(pcm.len() as u32).to_le_bytes());
    out.extend_from_slice(pcm);
    out
}

/// Adds what was just said to what the agent has not heard yet, in clips of at most 30 s.
pub fn add_clip(mut clips: Vec<Vec<u8>>, pcm: &[u8]) -> Vec<Vec<u8>> {
    if pcm.len() < MIN_CLIP_BYTES {
        return clips;
    }
    if let Some(last) = clips.last_mut()
        && last.len() + pcm.len() <= PENDING_MIC_BYTES
    {
        last.extend_from_slice(pcm);
        return clips;
    }
    clips.push(pcm.to_vec());
    clips
}

pub fn pcm_of(audio: &[f32]) -> Vec<u8> {
    float_to_pcm16(audio)
}

pub async fn transcribe_clips(
    clips: &[Vec<u8>],
    transcriber: &dyn CallTranscriber,
) -> Result<String, String> {
    let mut texts = Vec::new();
    for pcm in clips {
        let name = format!("live-{}.wav", now_ms());
        let text = transcriber
            .transcribe(wav(pcm), name)
            .await?
            .trim()
            .to_owned();
        if !text.is_empty() {
            texts.push(text);
        }
    }
    Ok(texts.join(" "))
}

pub fn wav_ms(audio: &[u8]) -> f64 {
    if audio.len() < 44 {
        return 0.0;
    }
    let bps = u32::from_le_bytes([audio[28], audio[29], audio[30], audio[31]]);
    if bps == 0 {
        return 0.0;
    }
    (audio.len() - 44) as f64 / bps as f64 * 1000.0
}
