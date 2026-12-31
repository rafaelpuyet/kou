use super::{PENDING_MIC_BYTES, SAMPLE_RATE};

/// Converts 16-bit little-endian PCM bytes to mono f32 samples in [-1, 1).
pub fn pcm_to_f32(pcm: &[u8]) -> Vec<f32> {
    let samples = pcm.len() / 2;
    let mut out = Vec::with_capacity(samples);
    for index in 0..samples {
        let value = i16::from_le_bytes([pcm[index * 2], pcm[index * 2 + 1]]);
        out.push(value as f32 / 32768.0);
    }
    out
}

/// Converts mono f32 samples to 16-bit little-endian PCM bytes, clamping to [-1, 1].
pub fn f32_to_pcm16(audio: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(audio.len() * 2);
    for sample in audio {
        let value = sample.clamp(-1.0, 1.0);
        out.extend_from_slice(&((value * 32767.0).round() as i16).to_le_bytes());
    }
    out
}

/// Wraps 16 kHz mono 16-bit PCM in a minimal RIFF/WAVE header.
pub fn wav(pcm: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(44 + pcm.len());
    let data_len = pcm.len() as u32;
    let byte_rate = (SAMPLE_RATE as u32) * 2;
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_len).to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&(SAMPLE_RATE as u32).to_le_bytes());
    out.extend_from_slice(&byte_rate.to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_len.to_le_bytes());
    out.extend_from_slice(pcm);
    out
}

/// Appends what was just said to the pending clips, keeping each clip at most 30 s.
/// Fragments shorter than 250 ms are ignored.
pub fn add_clip(clips: &mut Vec<Vec<u8>>, pcm: &[u8]) {
    if pcm.len() < SAMPLE_RATE * 2 / 4 {
        return;
    }
    if let Some(last) = clips.last_mut()
        && last.len() + pcm.len() <= PENDING_MIC_BYTES
    {
        last.extend_from_slice(pcm);
        return;
    }
    clips.push(pcm.to_vec());
}
