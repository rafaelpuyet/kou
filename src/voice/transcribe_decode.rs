use std::sync::Arc;

use crate::voice::audio::{AudioContainer, decode_audio, decode_wav, detect_container};

pub type DecoderFn = Arc<dyn Fn(&[u8]) -> Result<Vec<f32>, String> + Send + Sync>;

#[derive(Clone, Default)]
pub struct AudioDecoderSeams {
    pub ogg: Option<DecoderFn>,
    pub mp3: Option<DecoderFn>,
    pub mp4: Option<DecoderFn>,
    pub aac: Option<DecoderFn>,
}

fn refusal(label: &str) -> String {
    format!(
        "local STT does not decode {label}: only WAV, Ogg/Opus and MP3 are decoded locally; use an OpenAI-compatible STT provider for other formats"
    )
}

fn decode_container(
    bytes: &[u8],
    seam: Option<&DecoderFn>,
    allow_remote: bool,
    label: &str,
) -> Result<Vec<f32>, String> {
    if let Some(decoder) = seam {
        decoder(bytes)
    } else if allow_remote {
        decode_audio(bytes)
    } else {
        Err(refusal(label))
    }
}

pub(crate) fn decode_with_seams(
    bytes: &[u8],
    seams: &AudioDecoderSeams,
    allow_remote_containers: bool,
) -> Result<Vec<f32>, String> {
    match detect_container(bytes) {
        Some(AudioContainer::Wav) => decode_wav(bytes),
        Some(AudioContainer::Mp4) => decode_container(
            bytes,
            seams.mp4.as_ref(),
            allow_remote_containers,
            "M4A/MP4 (AAC) audio",
        ),
        Some(AudioContainer::Aac) => decode_container(
            bytes,
            seams.aac.as_ref(),
            allow_remote_containers,
            "AAC (ADTS) audio",
        ),
        Some(AudioContainer::Ogg) => {
            decode_container(bytes, seams.ogg.as_ref(), false, "Ogg/Opus audio")
        }
        Some(AudioContainer::Mp3) => {
            decode_container(bytes, seams.mp3.as_ref(), false, "MP3 audio")
        }
        Some(AudioContainer::Flac) => decode_audio(bytes),
        None if allow_remote_containers => decode_audio(bytes),
        None => Err(refusal("an unrecognised container")),
    }
}
