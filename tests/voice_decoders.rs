// Audio decoders for local STT: container detection, symphonia formats, mono 16 kHz output and chunking.
use kou::gateway::http::MAX_AUDIO_UPLOAD;
use kou::voice::audio::{AudioContainer, decode_audio, detect_container, encode_wav16};
use kou::voice::audio_chunks::{
    ChunkLimits, MAX_AUDIO_CHUNK_BYTES, MAX_AUDIO_CHUNK_SECONDS, split_audio_for_transcription,
};

fn pcm16_wav(rate: u32, channels: u16, samples: &[i16]) -> Vec<u8> {
    let (block, data) = (channels * 2, samples.len() * 2);
    let mut out = Vec::with_capacity(44 + data);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&((36 + data) as u32).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&[16, 0, 0, 0, 1, 0]);
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&rate.to_le_bytes());
    out.extend_from_slice(&(rate * block as u32).to_le_bytes());
    out.extend_from_slice(&block.to_le_bytes());
    out.extend_from_slice(&[16, 0, b'd', b'a', b't', b'a']);
    out.extend_from_slice(&(data as u32).to_le_bytes());
    for sample in samples {
        out.extend_from_slice(&sample.to_le_bytes());
    }
    out
}

fn wav_pcm16(chunk: &[u8]) -> (u16, u32, u16, usize) {
    assert_eq!(&chunk[0..4], b"RIFF");
    assert_eq!(&chunk[8..12], b"WAVE");
    let channels = u16::from_le_bytes([chunk[22], chunk[23]]);
    let rate = u32::from_le_bytes(chunk[24..28].try_into().unwrap());
    let bits = u16::from_le_bytes([chunk[34], chunk[35]]);
    let data = u32::from_le_bytes(chunk[40..44].try_into().unwrap()) as usize;
    assert_eq!(chunk.len(), 44 + data);
    (channels, rate, bits, data / (channels as usize * 2))
}

/// MPEG-1 Layer III silence: 128 kbps, 44.1 kHz, stereo, 417-byte frames with empty granules.
fn silent_mp3(frames: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(frames * 417);
    for _ in 0..frames {
        let mut frame = vec![0u8; 417];
        frame[0..4].copy_from_slice(&[0xff, 0xfb, 0x90, 0x00]);
        out.extend_from_slice(&frame);
    }
    out
}

/// One ADTS AAC-LC mono frame with an empty raw data block (silence, 1024 samples).
fn silent_aac_adts() -> Vec<u8> {
    let payload = [0x00, 0x00, 0x00, 0x07];
    let frame_len = (7 + payload.len()) as u16;
    let mut out = Vec::with_capacity(frame_len as usize);
    out.extend_from_slice(&[0xff, 0xf1, 0x50, 0x40]);
    out.push((frame_len >> 3) as u8);
    out.push((((frame_len & 0x07) << 5) | 0x1f) as u8);
    out.push(0xfc);
    out.extend_from_slice(&payload);
    out
}

fn ogg_crc(page: &mut [u8]) {
    let mut crc = 0u32;
    for (index, byte) in page.iter_mut().enumerate() {
        let value = if (22..26).contains(&index) { 0 } else { *byte };
        crc ^= (value as u32) << 24;
        for _ in 0..8 {
            crc = if crc & 0x8000_0000 != 0 {
                (crc << 1) ^ 0x04c1_1db7
            } else {
                crc << 1
            };
        }
    }
    page[22..26].copy_from_slice(&crc.to_le_bytes());
}

fn ogg_page(header_type: u8, sequence: u32, granule: u64, payload: &[u8]) -> Vec<u8> {
    let mut page = Vec::with_capacity(27 + payload.len());
    page.extend_from_slice(b"OggS");
    page.push(0);
    page.push(header_type);
    page.extend_from_slice(&granule.to_le_bytes());
    page.extend_from_slice(&1u32.to_le_bytes());
    page.extend_from_slice(&sequence.to_le_bytes());
    page.extend_from_slice(&0u32.to_le_bytes());
    if payload.is_empty() {
        page.push(0);
    } else {
        page.push(1);
        page.push(payload.len() as u8);
        page.extend_from_slice(payload);
    }
    ogg_crc(&mut page);
    page
}

fn opus_ogg() -> Vec<u8> {
    let mut head = Vec::new();
    head.extend_from_slice(b"OpusHead");
    head.push(1);
    head.push(1);
    head.extend_from_slice(&0u16.to_le_bytes());
    head.extend_from_slice(&48_000u32.to_le_bytes());
    head.extend_from_slice(&0i16.to_le_bytes());
    head.push(0);
    let mut tags = Vec::new();
    tags.extend_from_slice(b"OpusTags");
    tags.extend_from_slice(&0u32.to_le_bytes());
    tags.extend_from_slice(&0u32.to_le_bytes());
    let mut out = ogg_page(0x02, 0, 0, &head);
    out.extend_from_slice(&ogg_page(0x00, 1, 0, &tags));
    out.extend_from_slice(&ogg_page(0x00, 2, 480, &[0x00]));
    out.extend_from_slice(&ogg_page(0x04, 3, 480, &[]));
    out
}

/// FLAC stream with one 4096-sample silence frame at 44.1 kHz mono.
const SILENT_FLAC: &[u8] = &[
    102, 76, 97, 67, 128, 0, 0, 34, 16, 0, 16, 0, 0, 0, 11, 0, 0, 11, 10, 196, 64, 240, 0, 0, 16,
    0, 8, 41, 247, 23, 64, 170, 177, 171, 152, 179, 62, 174, 33, 222, 225, 34, 255, 248, 192, 0, 0,
    7, 0, 0, 0, 0, 30,
];

#[test]
fn synthetic_flac_decodes_to_mono_16khz() {
    assert_eq!(detect_container(SILENT_FLAC), Some(AudioContainer::Flac));
    let samples = decode_audio(SILENT_FLAC).unwrap();
    assert_eq!(samples.len(), 1_486);
    assert!(samples.iter().all(|sample| sample.abs() < 1e-3));
}

#[test]
fn stereo_wav_at_another_rate_is_mixed_to_mono_16khz_with_linear_resampling() {
    assert_eq!(MAX_AUDIO_UPLOAD, 256 * 1024 * 1024);
    assert_eq!(MAX_AUDIO_CHUNK_SECONDS, 300.0);
    assert_eq!(MAX_AUDIO_CHUNK_BYTES, 20 * 1024 * 1024);
    let stereo: Vec<i16> = (0..200).flat_map(|_| [1000i16, 3000]).collect();
    let wav = pcm16_wav(22_050, 2, &stereo);
    assert_eq!(detect_container(&wav), Some(AudioContainer::Wav));
    let samples = decode_audio(&wav).unwrap();
    assert_eq!(samples.len(), 145);
    let expected = 2000.0 / 32_768.0;
    assert!(
        samples
            .iter()
            .all(|sample| (sample - expected).abs() < 1e-6)
    );
}

#[test]
fn synthetic_mp3_decodes_and_chunks_into_16khz_wav16() {
    let mp3 = silent_mp3(10);
    assert_eq!(detect_container(&mp3), Some(AudioContainer::Mp3));
    let samples = decode_audio(&mp3).unwrap();
    assert!(
        (4_000..=4_400).contains(&samples.len()),
        "unexpected decoded length {}",
        samples.len()
    );
    assert!(
        samples
            .iter()
            .all(|sample| sample.is_finite() && sample.abs() < 1e-3)
    );

    let mut tagged = b"ID3\x04\x00\x00\x00\x00\x00\x00".to_vec();
    tagged.extend_from_slice(&mp3);
    assert_eq!(detect_container(&tagged), Some(AudioContainer::Mp3));
    assert_eq!(decode_audio(&tagged).unwrap().len(), samples.len());

    let decoder = |bytes: &[u8]| decode_audio(bytes);
    let whole =
        split_audio_for_transcription(&mp3, "call.mp3", &ChunkLimits::default(), Some(&decoder));
    assert_eq!(whole.len(), 1);
    assert_eq!(whole[0].bytes, mp3);
    let limits = ChunkLimits {
        max_seconds: Some(0.05),
        max_bytes: Some(1_000),
    };
    let chunks = split_audio_for_transcription(&mp3, "call.mp3", &limits, Some(&decoder));
    assert!(chunks.len() > 1);
    let mut total = 0usize;
    for chunk in &chunks {
        assert_eq!(chunk.filename, "call.wav");
        let (channels, rate, bits, frames) = wav_pcm16(&chunk.bytes);
        assert_eq!((channels, rate, bits), (1, 16_000, 16));
        assert!(frames <= 500);
        total += frames;
    }
    assert_eq!(total, samples.len());
}

#[test]
fn synthetic_aac_adts_decodes_to_mono_16khz() {
    let frame = silent_aac_adts();
    let aac: Vec<u8> = (0..4).flat_map(|_| frame.clone()).collect();
    assert_eq!(detect_container(&aac), Some(AudioContainer::Aac));
    let samples = decode_audio(&aac).unwrap();
    assert!(
        (1_400..=1_600).contains(&samples.len()),
        "unexpected length {}",
        samples.len()
    );
    assert!(samples.iter().all(|sample| sample.is_finite()));
}

#[test]
fn ogg_opus_decodes_and_malformed_input_has_a_readable_error() {
    let mut encoder = opus_pure::OpusEncoder::new(16_000, 1, opus_pure::Application::Voip).unwrap();
    let pcm = vec![0i16; 16_000];
    let opus = encoder.encode_ogg_s16(&pcm, Vec::new()).unwrap();
    assert_eq!(detect_container(&opus), Some(AudioContainer::Ogg));
    let samples = decode_audio(&opus).unwrap();
    assert!(
        (15_000..=17_000).contains(&samples.len()),
        "unexpected length {}",
        samples.len()
    );
    assert!(samples.iter().all(|sample| sample.is_finite()));

    let broken = opus_ogg();
    let error = decode_audio(&broken).unwrap_err();
    assert!(error.contains("Ogg/Opus"), "{error}");
}

#[test]
fn corrupt_unknown_and_empty_inputs_have_readable_errors() {
    assert!(decode_audio(b"").unwrap_err().contains("empty input"));
    assert!(
        decode_audio(b"not an audio file")
            .unwrap_err()
            .contains("unrecognised container")
    );
    assert_eq!(
        detect_container(b"\0\0\0\x18ftypM4A "),
        Some(AudioContainer::Mp4)
    );
    assert!(
        decode_audio(b"\0\0\0\x18ftypM4A ")
            .unwrap_err()
            .contains("M4A/MP4 (AAC) audio")
    );
    assert!(
        decode_audio(b"fLaC\0\0\0")
            .unwrap_err()
            .contains("FLAC audio")
    );
    let truncated_mp3 = b"ID3\x04\0\0\0\0\0\0";
    let error = decode_audio(truncated_mp3).unwrap_err();
    assert!(error.contains("could not decode the MP3 audio"), "{error}");
    let empty_wav = encode_wav16(&[], 16_000);
    assert!(decode_audio(&empty_wav).unwrap().is_empty());
    let chunks = split_audio_for_transcription(b"", "empty.wav", &ChunkLimits::default(), None);
    assert_eq!(chunks.len(), 1);
    assert!(chunks[0].bytes.is_empty());
}

#[test]
fn real_wav_fixture_decodes_to_16khz_mono() {
    let bytes = std::fs::read("tests/fixtures/call-hello.wav").unwrap();
    assert_eq!(detect_container(&bytes), Some(AudioContainer::Wav));
    let samples = decode_audio(&bytes).unwrap();
    assert_eq!(samples.len(), 40_960);
    assert!(samples.iter().all(|sample| sample.is_finite()));
}

#[test]
fn truncated_mp3_stream_decodes_the_complete_frames() {
    let mut mp3 = silent_mp3(4);
    let full = decode_audio(&mp3).unwrap();
    mp3.truncate(mp3.len() - 100);
    let partial = decode_audio(&mp3).unwrap();
    assert!(!partial.is_empty());
    assert!(partial.len() <= full.len());
    assert!(partial.iter().all(|sample| sample.is_finite()));
}
