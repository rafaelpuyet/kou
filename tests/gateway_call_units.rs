//! Unit behaviours of call processing: speech gate, sentences, detector, mono and recording.
use std::collections::VecDeque;
use std::time::{Duration, Instant};

use kou::gateway::call::live_hearing::{Hearing, HearingEvent, SpeechModel};
use kou::gateway::call::{
    GateDecision, OnScreen, Recording, SpeechGate, call_audio_path, mono::mono_audio, new_call_id,
    on_screen_phrase, recover_call, take_sentences,
};
use kou_protocol::CallTurn;
use kou_protocol::common::SaidRole;

struct SequenceModel {
    probabilities: VecDeque<f32>,
}

impl SpeechModel for SequenceModel {
    fn speech_probability(&mut self, _frame: &[f32]) -> f32 {
        self.probabilities.pop_front().unwrap_or(0.0)
    }

    fn reset(&mut self) {}
}

#[test]
fn speech_gate_sentences_and_hearing_behave_like_the_baseline() {
    let mut gate = SpeechGate::new();
    assert_eq!(gate.frame(true), Some(GateDecision::Pending));
    let results: Vec<_> = (0..5).map(|_| gate.frame(false)).collect();
    assert!(results.contains(&Some(GateDecision::Discarded)));

    let mut gate = SpeechGate::new();
    assert_eq!(gate.frame(true), Some(GateDecision::Pending));
    assert_eq!(gate.frame(false), None);
    assert_eq!(gate.frame(true), None);
    assert_eq!(gate.frame(false), None);
    assert_eq!(gate.frame(true), Some(GateDecision::Confirmed));
    gate.frame(true);
    gate.frame(false);
    gate.frame(true);
    gate.reset();
    assert_eq!(gate.frame(false), None);
    assert_eq!(gate.frame(true), Some(GateDecision::Pending));

    let (sentences, rest) = take_sentences("El Sr. Perez llega. Son 3.30 pesos. Hola! fin", 240);
    assert_eq!(
        sentences,
        vec!["El Sr. Perez llega.", "Son 3.30 pesos.", "Hola!"]
    );
    assert_eq!(rest, " fin");
    let (long, rest) = take_sentences(&"palabra ".repeat(60), 100);
    assert!(!long.is_empty() && rest.chars().count() <= 100);
    assert_eq!(
        on_screen_phrase(OnScreen::Approval, "es-MX"),
        "Necesito tu aprobación en la pantalla."
    );
    assert_eq!(
        on_screen_phrase(OnScreen::Handoff, "en"),
        "I need you to take over the browser on the screen."
    );

    let mut probabilities = VecDeque::from([1.0, 1.0, 1.0]);
    probabilities.extend(vec![0.0; 25]);
    let mut hearing = Hearing::new(Box::new(SequenceModel { probabilities }));
    let mut events = Vec::new();
    for _ in 0..28 {
        hearing.feed(&vec![0u8; 1024], &mut events);
    }
    assert!(matches!(events.first(), Some(HearingEvent::Pending)));
    let start = events
        .iter()
        .position(|event| matches!(event, HearingEvent::Start));
    let end = events
        .iter()
        .position(|event| matches!(event, HearingEvent::End(bytes) if !bytes.is_empty()));
    assert!(start.is_some() && end.is_some() && start < end);

    let mut hearing = Hearing::new(Box::new(SequenceModel {
        probabilities: VecDeque::from([1.0]),
    }));
    let mut events = Vec::new();
    hearing.feed(&vec![0u8; 1024], &mut events);
    assert_eq!(events, vec![HearingEvent::Pending]);
    let mut dismissed = Vec::new();
    hearing.tick(Instant::now() + Duration::from_millis(400), &mut dismissed);
    assert_eq!(dismissed, vec![HearingEvent::Discarded]);
}

fn wav_channels(channels: u16, samples: &[i16]) -> Vec<u8> {
    let data = samples.len() * 2;
    let mut out = Vec::with_capacity(44 + data);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&((36 + data) as u32).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&16_000u32.to_le_bytes());
    out.extend_from_slice(&(32_000u32 * channels as u32).to_le_bytes());
    out.extend_from_slice(&(2u16 * channels).to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(data as u32).to_le_bytes());
    for sample in samples {
        out.extend_from_slice(&sample.to_le_bytes());
    }
    out
}

fn hex(text: &str) -> Vec<u8> {
    (0..text.len())
        .step_by(2)
        .map(|index| u8::from_str_radix(&text[index..index + 2], 16).unwrap())
        .collect()
}

#[test]
fn mono_mixes_stereo_wav_and_rewrites_the_opus_header() {
    let stereo = wav_channels(2, &[10_000, 0, 0, -10_000, 32_000, 32_000]);
    let mono = wav_channels(1, &[7071, -7071, 32_767]);
    assert_eq!(mono_audio(&stereo).as_deref(), Some(mono.as_slice()));

    let stereo_page = hex(
        "4f6767530002000000000000000030b122400000000019b045dd01134f7075734865616401023801803e0000000000",
    );
    let mono_page = hex(
        "4f6767530002000000000000000030b12240000000005de7b72801134f7075734865616401013801803e0000030300",
    );
    let packets = b"OggS audio packets";
    let mut stored = stereo_page.clone();
    stored.extend_from_slice(packets);
    let mut expected = mono_page.clone();
    expected.extend_from_slice(packets);
    assert_eq!(mono_audio(&stored).as_deref(), Some(expected.as_slice()));
}

#[test]
fn recording_joins_tracks_and_recovers_a_cut_call() {
    let dir = tempfile::tempdir().unwrap();
    let id = new_call_id();
    let started = kou::gateway::devices::now_ms() - 60_000;
    let mut recording =
        Recording::new(dir.path(), &id, started, "user", Some("other-chat")).unwrap();
    recording
        .mic(&vec![1u8; 32_000 * 5], started + 5_000)
        .unwrap();
    recording
        .turn(&CallTurn::Said {
            role: SaidRole::User,
            text: "book the table".to_owned(),
            at: started + 4_000,
        })
        .unwrap();
    drop(recording);
    let recovered = recover_call(dir.path(), &id, started, "user").unwrap();
    assert_eq!(recovered.ending, "interrupted");
    assert_eq!(recovered.audio, "ready");
    assert_eq!(recovered.chat_session_id.as_deref(), Some("other-chat"));
    assert_eq!(recovered.turns.len(), 1);
    recovered.settle();
    let path = call_audio_path(dir.path(), &id).unwrap();
    assert_eq!(
        path.extension().and_then(|value| value.to_str()),
        Some("opus")
    );
    assert!(path.is_file());
    let bytes = std::fs::read(&path).unwrap();
    assert_eq!(&bytes[0..4], b"OggS");
    let decoded = kou::voice::audio::decode_audio(&bytes).unwrap();
    assert!(!decoded.is_empty());
    assert!(
        !dir.path()
            .join("calls")
            .join(format!("{id}.mic.pcm"))
            .exists()
    );
}
