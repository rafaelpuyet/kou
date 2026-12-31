//! Encodes the mic and voice PCM tracks into a stereo Ogg/Opus recording.
use std::fs;
use std::path::Path;

use opus_pure::{Application, OpusEncoder};

const RATE: i32 = 16_000;
const BITRATE_BPS: i32 = 96_000;

pub(super) fn encode_stereo_opus(
    mic_path: &Path,
    voice_path: &Path,
    output_path: &Path,
    pcm_bytes: usize,
) -> Result<(), String> {
    let frames = pcm_bytes / 2;
    let mut mic = fs::read(mic_path).map_err(|error| error.to_string())?;
    let mut voice = fs::read(voice_path).map_err(|error| error.to_string())?;
    mic.resize(frames * 2, 0);
    voice.resize(frames * 2, 0);
    let mut samples = Vec::with_capacity(frames * 2);
    for frame in 0..frames {
        let offset = frame * 2;
        samples.push(i16::from_le_bytes([mic[offset], mic[offset + 1]]));
        samples.push(i16::from_le_bytes([voice[offset], voice[offset + 1]]));
    }
    let mut encoder =
        OpusEncoder::new(RATE, 2, Application::Audio).map_err(|error| error.to_string())?;
    encoder.bitrate_bps = BITRATE_BPS;
    let bytes = encoder
        .encode_ogg_s16(&samples, Vec::new())
        .map_err(|error| error.to_string())?;
    let part = output_path.with_extension("opus.part");
    fs::write(&part, &bytes).map_err(|error| error.to_string())?;
    fs::rename(&part, output_path).map_err(|error| {
        let _ = fs::remove_file(&part);
        error.to_string()
    })
}
