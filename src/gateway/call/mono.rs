//! Mixes a stereo stored call recording into one channel while keeping its format.

const WAV_HEADER: usize = 44;
/// Each voice keeps the power it had in one ear once it is in both.
const LEVEL: f64 = std::f64::consts::FRAC_1_SQRT_2;
/// The same for a decoder, which already halves the sum, in 1/256 dB.
const OPUS_GAIN: i32 = 771;

fn ogg_checksum(page: &[u8]) -> u32 {
    let mut crc: u32 = 0;
    for byte in page {
        crc ^= (*byte as u32) << 24;
        for _ in 0..8 {
            crc = if crc & 0x8000_0000 != 0 {
                (crc << 1) ^ 0x04c1_1db7
            } else {
                crc << 1
            };
        }
    }
    crc
}

fn mono_opus(bytes: &[u8]) -> Option<Vec<u8>> {
    if bytes.len() < 28 || &bytes[0..4] != b"OggS" || bytes[26] != 1 {
        return None;
    }
    let page_end = 28 + bytes[27] as usize;
    if page_end > bytes.len() {
        return None;
    }
    let mut page = bytes[..page_end].to_vec();
    let opus = &mut page[28..];
    if opus.len() < 19 || &opus[0..8] != b"OpusHead" || opus[9] != 2 || opus[18] != 0 {
        return None;
    }
    opus[9] = 1;
    let gain = i16::from_le_bytes([opus[16], opus[17]]) as i32 + OPUS_GAIN;
    let gain = gain.min(32767) as i16;
    opus[16..18].copy_from_slice(&gain.to_le_bytes());
    page[22..26].copy_from_slice(&0u32.to_le_bytes());
    let crc = ogg_checksum(&page);
    page[22..26].copy_from_slice(&crc.to_le_bytes());
    let mut out = page;
    out.extend_from_slice(&bytes[page_end..]);
    Some(out)
}

fn round_js(value: f64) -> i64 {
    (value + 0.5).floor() as i64
}

fn mix_sample(left: i16, right: i16) -> i16 {
    let mixed = round_js((left as f64 + right as f64) * LEVEL);
    mixed.clamp(-32768, 32767) as i16
}

fn mono_wav(bytes: &[u8]) -> Option<Vec<u8>> {
    if bytes.len() < WAV_HEADER
        || &bytes[0..4] != b"RIFF"
        || u16::from_le_bytes([bytes[22], bytes[23]]) != 2
    {
        return None;
    }
    let frames = (bytes.len() - WAV_HEADER) / 4;
    let data_bytes = frames * 2;
    let mut header = bytes[..WAV_HEADER].to_vec();
    header[4..8].copy_from_slice(&((36 + data_bytes) as u32).to_le_bytes());
    header[22..24].copy_from_slice(&1u16.to_le_bytes());
    let rate = u32::from_le_bytes([bytes[24], bytes[25], bytes[26], bytes[27]]);
    header[28..32].copy_from_slice(&(rate * 2).to_le_bytes());
    header[32..34].copy_from_slice(&2u16.to_le_bytes());
    header[40..44].copy_from_slice(&(data_bytes as u32).to_le_bytes());
    let mut out = Vec::with_capacity(WAV_HEADER + data_bytes);
    out.extend_from_slice(&header);
    for frame in 0..frames {
        let offset = WAV_HEADER + frame * 4;
        let left = i16::from_le_bytes([bytes[offset], bytes[offset + 1]]);
        let right = i16::from_le_bytes([bytes[offset + 2], bytes[offset + 3]]);
        out.extend_from_slice(&mix_sample(left, right).to_le_bytes());
    }
    Some(out)
}

/// A stored call with both voices in one channel; any other file returns `None` unchanged.
pub fn mono_audio(bytes: &[u8]) -> Option<Vec<u8>> {
    mono_opus(bytes).or_else(|| mono_wav(bytes))
}
