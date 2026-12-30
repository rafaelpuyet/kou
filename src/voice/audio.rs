use std::io::{Cursor, ErrorKind};

use symphonia::core::codecs::audio::{AudioDecoderOptions, well_known::CODEC_ID_OPUS};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::probe::Hint;
use symphonia::core::formats::{FormatOptions, TrackType};
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;

const STT_SAMPLE_RATE: u32 = 16_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AudioContainer {
    Wav,
    Ogg,
    Mp3,
    Mp4,
    Aac,
    Flac,
}

impl AudioContainer {
    pub fn label(self) -> &'static str {
        match self {
            Self::Wav => "WAV (RIFF)",
            Self::Ogg => "Ogg/Opus",
            Self::Mp3 => "MP3",
            Self::Mp4 => "M4A/MP4 (AAC)",
            Self::Aac => "AAC (ADTS)",
            Self::Flac => "FLAC",
        }
    }

    fn extension(self) -> &'static str {
        match self {
            Self::Wav => "wav",
            Self::Ogg => "ogg",
            Self::Mp3 => "mp3",
            Self::Mp4 => "m4a",
            Self::Aac => "aac",
            Self::Flac => "flac",
        }
    }
}

fn starts_with(bytes: &[u8], offset: usize, text: &[u8]) -> bool {
    bytes
        .get(offset..offset + text.len())
        .is_some_and(|slice| slice == text)
}

pub fn detect_container(bytes: &[u8]) -> Option<AudioContainer> {
    if bytes.len() < 4 {
        return None;
    }
    if bytes.len() >= 12 && starts_with(bytes, 0, b"RIFF") && starts_with(bytes, 8, b"WAVE") {
        return Some(AudioContainer::Wav);
    }
    if starts_with(bytes, 0, b"OggS") {
        return Some(AudioContainer::Ogg);
    }
    if starts_with(bytes, 0, b"ID3") {
        return Some(AudioContainer::Mp3);
    }
    if starts_with(bytes, 0, b"fLaC") {
        return Some(AudioContainer::Flac);
    }
    if bytes.len() >= 8 && starts_with(bytes, 4, b"ftyp") {
        return Some(AudioContainer::Mp4);
    }
    if bytes[0] == 0xff {
        let second = bytes[1];
        if (second & 0xf6) == 0xf0 {
            return Some(AudioContainer::Aac);
        }
        if (second & 0xe0) == 0xe0 {
            return Some(AudioContainer::Mp3);
        }
    }
    None
}

fn resample(samples: &[f32], from: u32, to: u32) -> Vec<f32> {
    let length = ((samples.len() as f64 * to as f64 / from as f64).round() as usize).max(1);
    let mut out = vec![0.0f32; length];
    let step = if samples.len() > 1 {
        (samples.len() - 1) as f64 / (length.max(2) - 1) as f64
    } else {
        0.0
    };
    for (index, slot) in out.iter_mut().enumerate() {
        let pos = index as f64 * step;
        let lo = pos.floor() as usize;
        let hi = (lo + 1).min(samples.len().saturating_sub(1));
        let a = samples.get(lo).copied().unwrap_or(0.0);
        let b = samples.get(hi).copied().unwrap_or(0.0);
        *slot = a + (b - a) * (pos - lo as f64) as f32;
    }
    out
}

pub fn to_stt_samples(channels: &[Vec<f32>], sample_rate: u32) -> Result<Vec<f32>, String> {
    let active: Vec<&Vec<f32>> = channels
        .iter()
        .filter(|channel| !channel.is_empty())
        .collect();
    if active.is_empty() {
        return Ok(Vec::new());
    }
    let mono: Vec<f32> = if active.len() == 1 {
        active[0].clone()
    } else {
        let frames = active
            .iter()
            .map(|channel| channel.len())
            .min()
            .unwrap_or(0);
        let mut mixed = vec![0.0f32; frames];
        for (index, slot) in mixed.iter_mut().enumerate() {
            let sum: f32 = active.iter().filter_map(|channel| channel.get(index)).sum();
            *slot = sum / active.len() as f32;
        }
        mixed
    };
    if sample_rate == STT_SAMPLE_RATE {
        return Ok(mono);
    }
    if sample_rate == 0 {
        return Err(
            "local STT could not decode the WAV (RIFF) audio: invalid sample rate".to_owned(),
        );
    }
    Ok(resample(&mono, sample_rate, STT_SAMPLE_RATE))
}

pub fn decode_wav(bytes: &[u8]) -> Result<Vec<f32>, String> {
    let mut reader = hound::WavReader::new(bytes)
        .map_err(|error| format!("local STT could not decode the WAV (RIFF) audio: {error}"))?;
    let spec = reader.spec();
    if spec.channels == 0 || spec.sample_rate == 0 {
        return Err("local STT could not decode the WAV (RIFF) audio: invalid format".to_owned());
    }
    let sample_format = spec.sample_format;
    let bits = spec.bits_per_sample;
    let read_error =
        |error: hound::Error| format!("local STT could not decode the WAV (RIFF) audio: {error}");
    let interleaved: Vec<f32> = match (sample_format, bits) {
        (hound::SampleFormat::Int, 8) => reader
            .samples::<i8>()
            .map(|sample| sample.map(|value| value as f32 / 128.0))
            .collect::<Result<Vec<_>, _>>()
            .map_err(read_error)?,
        (hound::SampleFormat::Int, 16) => reader
            .samples::<i16>()
            .map(|sample| sample.map(|value| value as f32 / 32_768.0))
            .collect::<Result<Vec<_>, _>>()
            .map_err(read_error)?,
        (hound::SampleFormat::Int, 24) => reader
            .samples::<i32>()
            .map(|sample| sample.map(|value| value as f32 / 8_388_608.0))
            .collect::<Result<Vec<_>, _>>()
            .map_err(read_error)?,
        (hound::SampleFormat::Int, 32) => reader
            .samples::<i32>()
            .map(|sample| sample.map(|value| value as f32 / 2_147_483_648.0))
            .collect::<Result<Vec<_>, _>>()
            .map_err(read_error)?,
        (hound::SampleFormat::Float, 32) => reader
            .samples::<f32>()
            .collect::<Result<Vec<_>, _>>()
            .map_err(read_error)?,
        _ => {
            return Err(format!(
                "local STT could not decode the WAV (RIFF) audio: unsupported sample format {bits}-bit"
            ));
        }
    };
    let channels = spec.channels as usize;
    let mut channel_data: Vec<Vec<f32>> = vec![Vec::new(); channels];
    for (index, sample) in interleaved.into_iter().enumerate() {
        channel_data[index % channels].push(sample);
    }
    to_stt_samples(&channel_data, spec.sample_rate)
}

fn decode_symphonia(bytes: &[u8], container: AudioContainer) -> Result<Vec<f32>, String> {
    let label = container.label();
    let decode_error =
        |reason: String| format!("local STT could not decode the {label} audio: {reason}");
    let mut hint = Hint::new();
    hint.with_extension(container.extension());
    let source = MediaSourceStream::new(Box::new(Cursor::new(bytes)), Default::default());
    let mut format = symphonia::default::get_probe()
        .probe(
            &hint,
            source,
            FormatOptions::default(),
            MetadataOptions::default(),
        )
        .map_err(|error| decode_error(error.to_string()))?;
    let track = format
        .default_track(TrackType::Audio)
        .ok_or_else(|| decode_error("no audio track".to_owned()))?;
    let params = track
        .codec_params
        .as_ref()
        .and_then(|params| params.audio())
        .ok_or_else(|| decode_error("missing audio codec parameters".to_owned()))?;
    if params.codec == CODEC_ID_OPUS {
        let (channels, rate) = super::audio_opus::decode_ogg_opus(bytes).map_err(decode_error)?;
        let samples = to_stt_samples(&channels, rate)?;
        if samples.is_empty() {
            return Err(format!("local STT decoded no audio from the {label} file"));
        }
        return Ok(samples);
    }
    let track_id = track.id;
    let mut decoder = symphonia::default::get_codecs()
        .make_audio_decoder(params, &AudioDecoderOptions::default())
        .map_err(|error| decode_error(error.to_string()))?;
    let mut channels: Vec<Vec<f32>> = Vec::new();
    let mut sample_rate = 0u32;
    let mut scratch: Vec<f32> = Vec::new();
    let mut decoded_frames = 0usize;
    let mut last_error: Option<String> = None;
    loop {
        let packet = match format.next_packet() {
            Ok(Some(packet)) => packet,
            Ok(None) | Err(SymphoniaError::ResetRequired) => break,
            Err(SymphoniaError::IoError(error)) if error.kind() == ErrorKind::UnexpectedEof => {
                break;
            }
            Err(error) => {
                if decoded_frames == 0 {
                    return Err(decode_error(error.to_string()));
                }
                break;
            }
        };
        if packet.track_id != track_id {
            continue;
        }
        match decoder.decode(&packet) {
            Ok(buffer) => {
                let frames = buffer.frames();
                let planes = buffer.num_planes();
                let rate = buffer.spec().rate();
                if frames == 0 || planes == 0 || rate == 0 {
                    continue;
                }
                if sample_rate == 0 {
                    sample_rate = rate;
                } else if sample_rate != rate {
                    return Err(decode_error(format!(
                        "sample rate changed from {sample_rate} Hz to {rate} Hz"
                    )));
                }
                if channels.is_empty() {
                    channels = vec![Vec::new(); planes];
                } else if channels.len() != planes {
                    return Err(decode_error(format!(
                        "channel count changed from {} to {planes}",
                        channels.len()
                    )));
                }
                scratch.resize(buffer.samples_interleaved(), 0.0);
                buffer.copy_to_slice_interleaved(&mut scratch);
                for frame in scratch.chunks_exact(planes) {
                    for (channel, sample) in channels.iter_mut().zip(frame) {
                        channel.push(*sample);
                    }
                }
                decoded_frames += frames;
            }
            Err(SymphoniaError::ResetRequired) => break,
            Err(SymphoniaError::DecodeError(message)) => {
                last_error = Some(format!("malformed stream: {message}"));
            }
            Err(SymphoniaError::IoError(error)) if error.kind() == ErrorKind::UnexpectedEof => {
                break;
            }
            Err(SymphoniaError::IoError(error)) => last_error = Some(error.to_string()),
            Err(error) => return Err(decode_error(error.to_string())),
        }
    }
    if decoded_frames == 0 {
        return Err(match last_error {
            Some(error) => decode_error(error),
            None => format!("local STT decoded no audio from the {label} file"),
        });
    }
    let samples = to_stt_samples(&channels, sample_rate)?;
    if samples.is_empty() {
        return Err(format!("local STT decoded no audio from the {label} file"));
    }
    Ok(samples)
}

pub fn decode_audio(bytes: &[u8]) -> Result<Vec<f32>, String> {
    if bytes.is_empty() {
        return Err("local STT could not decode the audio: empty input".to_owned());
    }
    match detect_container(bytes) {
        Some(AudioContainer::Wav) => decode_wav(bytes),
        Some(container) => decode_symphonia(bytes, container),
        None => Err("local STT could not decode the audio: unrecognised container".to_owned()),
    }
}

pub fn encode_wav16(samples: &[f32], sample_rate: u32) -> Vec<u8> {
    let data_bytes = samples.len() * 2;
    let mut out = Vec::with_capacity(44 + data_bytes);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&((36 + data_bytes) as u32).to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&(sample_rate * 2).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(data_bytes as u32).to_le_bytes());
    for sample in samples {
        let value = sample.clamp(-1.0, 1.0);
        let quantized = (value * 32767.0).round() as i16;
        out.extend_from_slice(&quantized.to_le_bytes());
    }
    out
}
