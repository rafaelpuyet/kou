pub const MAX_AUDIO_CHUNK_SECONDS: f64 = 300.0;
/// 20 MiB keeps the multipart request under the 25 MB free-tier cap with room for framing.
pub const MAX_AUDIO_CHUNK_BYTES: usize = 20 * 1024 * 1024;
const CHUNK_SAMPLE_RATE: u32 = 16_000;
const CUT_SEARCH_SECONDS: u32 = 30;
const CUT_PAUSE_SECONDS: f64 = 0.2;
const CUT_STEP_SECONDS: f64 = 0.01;
const WAV_HEADER_BYTES: usize = 44;

#[derive(Debug, Clone)]
pub struct AudioChunk {
    pub bytes: Vec<u8>,
    pub filename: String,
}

#[derive(Debug, Clone, Default)]
pub struct ChunkLimits {
    pub max_seconds: Option<f64>,
    pub max_bytes: Option<usize>,
}

struct WavInfo {
    channels: usize,
    sample_rate: u32,
    byte_rate: u32,
    block_align: usize,
    bits_per_sample: u16,
    audio_format: u16,
    data_offset: usize,
    data_bytes: usize,
}

fn read_u16(bytes: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([bytes[offset], bytes[offset + 1]])
}

fn read_u32(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
    ])
}

fn parse_wav(bytes: &[u8]) -> Option<WavInfo> {
    if bytes.len() < WAV_HEADER_BYTES {
        return None;
    }
    if &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return None;
    }
    let mut format: Option<(u16, usize, u32, u32, usize, u16)> = None;
    let mut data_offset: Option<usize> = None;
    let mut data_bytes = 0usize;
    let mut offset = 12usize;
    while offset + 8 <= bytes.len() {
        let id = &bytes[offset..offset + 4];
        let size = read_u32(bytes, offset + 4) as usize;
        let payload = offset + 8;
        if id == b"fmt " && size >= 16 && payload + 16 <= bytes.len() {
            format = Some((
                read_u16(bytes, payload),
                read_u16(bytes, payload + 2) as usize,
                read_u32(bytes, payload + 4),
                read_u32(bytes, payload + 8),
                read_u16(bytes, payload + 12) as usize,
                read_u16(bytes, payload + 14),
            ));
        } else if id == b"data" {
            data_offset = Some(payload);
            data_bytes = size.min(bytes.len().saturating_sub(payload));
        }
        let next = payload.checked_add(size)?.checked_add(size % 2)?;
        if next <= offset {
            break;
        }
        offset = next;
    }
    let (audio_format, channels, sample_rate, byte_rate, block_align, bits_per_sample) = format?;
    let data_offset = data_offset?;
    if channels == 0 {
        return None;
    }
    Some(WavInfo {
        channels,
        sample_rate,
        byte_rate,
        block_align,
        bits_per_sample,
        audio_format,
        data_offset,
        data_bytes,
    })
}

fn wav_name(filename: &str) -> String {
    let trimmed = filename.trim();
    let name = if trimmed.is_empty() {
        "audio.wav"
    } else {
        trimmed
    };
    if name.to_ascii_lowercase().ends_with(".wav") {
        return name.to_owned();
    }
    let last_sep = name.rfind(['/', '\\']).map(|index| index + 1).unwrap_or(0);
    let base = match name.rfind('.') {
        Some(dot) if dot >= last_sep => &name[..dot],
        _ => name,
    };
    if base.is_empty() {
        "audio.wav".to_owned()
    } else {
        format!("{base}.wav")
    }
}

pub type AudioDecoder<'a> = &'a dyn Fn(&[u8]) -> Result<Vec<f32>, String>;

pub fn split_audio_for_transcription(
    audio: &[u8],
    filename: &str,
    limits: &ChunkLimits,
    decode: Option<AudioDecoder<'_>>,
) -> Vec<AudioChunk> {
    let max_seconds = limits
        .max_seconds
        .unwrap_or(MAX_AUDIO_CHUNK_SECONDS)
        .max(1.0);
    let max_bytes = limits.max_bytes.unwrap_or(MAX_AUDIO_CHUNK_BYTES).max(1);
    let whole = vec![AudioChunk {
        bytes: audio.to_vec(),
        filename: filename.to_owned(),
    }];
    if audio.len() <= WAV_HEADER_BYTES {
        return whole;
    }
    if let Some(wav) = parse_wav(audio) {
        let pcm16 = wav.audio_format == 1
            && wav.bits_per_sample == 16
            && wav.block_align == wav.channels * 2
            && wav.sample_rate > 0
            && wav.byte_rate == wav.sample_rate.wrapping_mul(wav.block_align as u32);
        if pcm16 {
            let total_frames = wav.data_bytes / wav.block_align;
            let max_frames = ((max_seconds * wav.sample_rate as f64).floor() as usize)
                .min(max_bytes / wav.block_align)
                .max(1);
            if total_frames <= max_frames {
                return whole;
            }
            return slice_wav16(audio, &wav, total_frames, max_frames, filename);
        }
    }
    if audio.len() <= max_bytes {
        return whole;
    }
    let Some(decode) = decode else {
        return whole;
    };
    let Ok(samples) = decode(audio) else {
        return whole;
    };
    if samples.is_empty() {
        return whole;
    }
    let max_samples = ((max_seconds * CHUNK_SAMPLE_RATE as f64).floor() as usize)
        .min(max_bytes / 2)
        .max(1);
    if samples.len() <= max_samples {
        return vec![AudioChunk {
            bytes: crate::voice::audio::encode_wav16(&samples, CHUNK_SAMPLE_RATE),
            filename: wav_name(filename),
        }];
    }
    split_pcm(&samples, max_samples, &wav_name(filename))
}

fn slice_wav16(
    audio: &[u8],
    wav: &WavInfo,
    total_frames: usize,
    max_frames: usize,
    filename: &str,
) -> Vec<AudioChunk> {
    let search_frames = ((CUT_SEARCH_SECONDS * wav.sample_rate) as usize).min(max_frames / 4);
    let pause_frames = ((CUT_PAUSE_SECONDS * wav.sample_rate as f64).round() as usize).max(1);
    let step_frames = ((CUT_STEP_SECONDS * wav.sample_rate as f64).round() as usize).max(1);
    let data_len = total_frames * wav.block_align;
    let data = &audio[wav.data_offset..wav.data_offset + data_len];
    let mut chunks = Vec::new();
    let mut start = 0usize;
    while total_frames - start > max_frames {
        let limit = start + max_frames;
        let from = (start + 1).max(limit.saturating_sub(search_frames));
        let cut = quietest_cut_frames(data, wav, limit, from, pause_frames, step_frames);
        chunks.push(AudioChunk {
            bytes: wav_slice(data, wav, start, cut),
            filename: filename.to_owned(),
        });
        start = cut;
    }
    chunks.push(AudioChunk {
        bytes: wav_slice(data, wav, start, total_frames),
        filename: filename.to_owned(),
    });
    chunks
}

fn frame_energy(data: &[u8], channels: usize, frame: usize) -> f64 {
    let mut energy = 0.0f64;
    let base = frame * channels;
    for channel in 0..channels {
        let offset = (base + channel) * 2;
        let sample = i16::from_le_bytes([data[offset], data[offset + 1]]) as f64;
        energy += sample * sample;
    }
    energy
}

fn quietest_cut_frames(
    data: &[u8],
    wav: &WavInfo,
    limit: usize,
    from: usize,
    pause_frames: usize,
    step_frames: usize,
) -> usize {
    let Some(last_start) = limit.checked_sub(pause_frames) else {
        return limit;
    };
    if last_start < from {
        return limit;
    }
    let span = limit - from;
    let mut energy = vec![0.0f64; span + 1];
    for index in 0..span {
        energy[index + 1] = energy[index] + frame_energy(data, wav.channels, from + index);
    }
    let mut best = limit;
    let mut best_energy = f64::INFINITY;
    let mut start = from;
    while start <= last_start {
        let offset = start - from;
        let window = energy[offset + pause_frames] - energy[offset];
        if window < best_energy {
            best_energy = window;
            best = start + pause_frames / 2;
        }
        start += step_frames;
    }
    best
}

fn wav_slice(data: &[u8], wav: &WavInfo, start_frame: usize, end_frame: usize) -> Vec<u8> {
    let data_bytes = (end_frame - start_frame) * wav.block_align;
    let mut out = Vec::with_capacity(WAV_HEADER_BYTES + data_bytes);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&((36 + data_bytes) as u32).to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&(wav.channels as u16).to_le_bytes());
    out.extend_from_slice(&wav.sample_rate.to_le_bytes());
    out.extend_from_slice(&(wav.sample_rate.wrapping_mul(wav.block_align as u32)).to_le_bytes());
    out.extend_from_slice(&(wav.block_align as u16).to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(data_bytes as u32).to_le_bytes());
    let source = start_frame * wav.block_align;
    out.extend_from_slice(&data[source..source + data_bytes]);
    out
}

fn split_pcm(samples: &[f32], max_samples: usize, filename: &str) -> Vec<AudioChunk> {
    let rate = CHUNK_SAMPLE_RATE as usize;
    let search = ((CUT_SEARCH_SECONDS as usize) * rate).min(max_samples / 4);
    let pause = ((CUT_PAUSE_SECONDS * rate as f64).round() as usize).max(1);
    let step = ((CUT_STEP_SECONDS * rate as f64).round() as usize).max(1);
    let mut chunks = Vec::new();
    let mut start = 0usize;
    while samples.len() - start > max_samples {
        let limit = start + max_samples;
        let from = (start + 1).max(limit.saturating_sub(search));
        let cut = quietest_cut_samples(samples, limit, from, pause, step);
        chunks.push(AudioChunk {
            bytes: crate::voice::audio::encode_wav16(&samples[start..cut], CHUNK_SAMPLE_RATE),
            filename: filename.to_owned(),
        });
        start = cut;
    }
    chunks.push(AudioChunk {
        bytes: crate::voice::audio::encode_wav16(&samples[start..], CHUNK_SAMPLE_RATE),
        filename: filename.to_owned(),
    });
    chunks
}

fn quietest_cut_samples(
    samples: &[f32],
    limit: usize,
    from: usize,
    pause: usize,
    step: usize,
) -> usize {
    let Some(last_start) = limit.checked_sub(pause) else {
        return limit;
    };
    if last_start < from {
        return limit;
    }
    let span = limit - from;
    let mut energy = vec![0.0f64; span + 1];
    for index in 0..span {
        let sample = samples.get(from + index).copied().unwrap_or(0.0) as f64;
        energy[index + 1] = energy[index] + sample * sample;
    }
    let mut best = limit;
    let mut best_energy = f64::INFINITY;
    let mut start = from;
    while start <= last_start {
        let offset = start - from;
        let window = energy[offset + pause] - energy[offset];
        if window < best_energy {
            best_energy = window;
            best = start + pause / 2;
        }
        start += step;
    }
    best
}
