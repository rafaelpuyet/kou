//! Pure-Rust decoder for Ogg/Opus audio used by local transcription.
use opus_pure::{MAX_PACKET_SAMPLES, OggOpusReader, Trim};

const DECODED_RATE: i32 = 48_000;

/// Decodes an Ogg/Opus stream into per-channel samples at 48 kHz with header trimming applied.
pub fn decode_ogg_opus(bytes: &[u8]) -> Result<(Vec<Vec<f32>>, u32), String> {
    let mut reader = OggOpusReader::new(bytes).map_err(|error| error.to_string())?;
    let head = reader.head().clone();
    let channel_count = head.channel_count as usize;
    let mut decoder = head
        .decoder(DECODED_RATE)
        .map_err(|error| error.to_string())?;
    let mut trim =
        Trim::new(&head, DECODED_RATE, channel_count).map_err(|error| error.to_string())?;
    let mut channels = vec![Vec::new(); channel_count];
    let mut block = vec![0.0f32; MAX_PACKET_SAMPLES * channel_count];
    for packet in reader.packets() {
        let packet = packet.map_err(|error| error.to_string())?;
        let frames = decoder
            .decode(&packet.data, MAX_PACKET_SAMPLES, &mut block)
            .map_err(|error| error.to_string())?;
        let kept = trim.keep(&packet, &block[..frames * channel_count]);
        for frame in kept.chunks_exact(channel_count) {
            for (channel, sample) in channels.iter_mut().zip(frame) {
                channel.push(*sample);
            }
        }
    }
    if channels.iter().all(Vec::is_empty) {
        return Err("decoded no audio".to_owned());
    }
    Ok((channels, DECODED_RATE as u32))
}
