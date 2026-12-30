use kou_local_runtime::vad::audio::{add_clip, f32_to_pcm16, pcm_to_f32, wav};
use kou_local_runtime::vad::{
    FrameOptions, FrameProcessor, MAX_SPEECH_MS, MIN_SPEECH_FRAMES, NEGATIVE_SPEECH_THRESHOLD,
    PENDING_MIC_BYTES, PRE_SPEECH_PAD_FRAMES, REDEMPTION_FRAMES, SAMPLE_RATE, SPEECH_THRESHOLD,
    SpeechModel, VAD_FRAME_BYTES, VAD_FRAME_SAMPLES, VadConfig, VadDetector, VadError, VadMessage,
    VadStep,
};
use std::sync::atomic::{AtomicUsize, Ordering};

const FRAME_LEN: usize = 4;

fn frame(marker: f32) -> Vec<f32> {
    vec![marker; FRAME_LEN]
}

fn messages(step: &VadStep) -> Vec<VadMessage> {
    step.events.iter().map(|event| event.message).collect()
}

#[test]
fn vad_defaults_match_call_configuration() {
    assert_eq!(SAMPLE_RATE, 16_000);
    assert_eq!(VAD_FRAME_SAMPLES, 512);
    assert_eq!(VAD_FRAME_BYTES, 1024);
    assert_eq!(SPEECH_THRESHOLD, 0.65);
    assert_eq!(NEGATIVE_SPEECH_THRESHOLD, 0.45);
    assert_eq!(REDEMPTION_FRAMES, 25);
    assert_eq!(PRE_SPEECH_PAD_FRAMES, 20);
    assert_eq!(MIN_SPEECH_FRAMES, 3);
    assert_eq!(MAX_SPEECH_MS, 30_000);
    assert_eq!(PENDING_MIC_BYTES, 16_000 * 2 * 30);
    let options = FrameOptions::default();
    assert_eq!(options.frame_ms(), 32);
    assert_eq!(options.positive_threshold, SPEECH_THRESHOLD);
    assert_eq!(options.negative_threshold, NEGATIVE_SPEECH_THRESHOLD);
    assert_eq!(options.redemption_frames, REDEMPTION_FRAMES);
    assert_eq!(options.pre_speech_pad_frames, PRE_SPEECH_PAD_FRAMES);
    assert_eq!(options.min_speech_frames, MIN_SPEECH_FRAMES);
    assert_eq!(VadConfig::default().max_speech_ms, MAX_SPEECH_MS);
}

#[test]
fn speech_segment_keeps_padded_prefix_and_trailing_redemption_frames() {
    let mut processor = FrameProcessor::new(FrameOptions::default());
    let mut marker = 0.0f32;
    for _ in 0..30 {
        marker += 1.0;
        let outcome = processor.process(&frame(marker), 0.1);
        assert_eq!(outcome.message, None);
        assert!(!processor.is_speaking());
    }
    // 30 silence frames were trimmed to the last 20 (markers 11..=30).
    let mut events = Vec::new();
    let start = processor.process(&frame(31.0), 0.8);
    assert_eq!(start.message, Some(VadMessage::SpeechStart));
    assert!(processor.is_speaking());
    events.push(start.message.unwrap());
    for value in [32.0, 33.0] {
        let outcome = processor.process(&frame(value), 0.8);
        assert_eq!(outcome.message, None);
    }
    for index in 0..REDEMPTION_FRAMES {
        let before_end = processor.process(&frame(100.0 + index as f32), 0.1);
        if index + 1 < REDEMPTION_FRAMES {
            assert_eq!(before_end.message, None);
        } else {
            assert_eq!(before_end.message, Some(VadMessage::SpeechEnd));
            events.push(VadMessage::SpeechEnd);
            let frames = 20 + 3 + REDEMPTION_FRAMES;
            assert_eq!(before_end.audio.len(), frames * FRAME_LEN);
            assert_eq!(&before_end.audio[..FRAME_LEN], &frame(11.0)[..]);
            assert_eq!(
                &before_end.audio[20 * FRAME_LEN..21 * FRAME_LEN],
                &frame(31.0)[..]
            );
            assert_eq!(
                &before_end.audio[frames * FRAME_LEN - FRAME_LEN..],
                &frame(100.0 + (REDEMPTION_FRAMES - 1) as f32)[..]
            );
        }
    }
    assert_eq!(events, vec![VadMessage::SpeechStart, VadMessage::SpeechEnd]);
    assert!(!processor.is_speaking());
}

#[test]
fn redemption_counter_resets_on_speech_and_ignores_middle_probabilities() {
    let mut processor = FrameProcessor::new(FrameOptions::default());
    for _ in 0..3 {
        processor.process(&frame(1.0), 0.8);
    }
    for _ in 0..10 {
        assert_eq!(processor.process(&frame(1.0), 0.1).message, None);
    }
    // A positive frame resets redemption; middle values neither count nor reset it.
    assert_eq!(processor.process(&frame(1.0), 0.65).message, None);
    for _ in 0..24 {
        assert_eq!(processor.process(&frame(1.0), 0.449).message, None);
    }
    assert_eq!(
        processor
            .process(&frame(1.0), NEGATIVE_SPEECH_THRESHOLD)
            .message,
        None,
        "0.45 is not below the negative threshold"
    );
    assert_eq!(
        processor.process(&frame(1.0), 0.449).message,
        Some(VadMessage::SpeechEnd)
    );
    assert!(!processor.is_speaking());
}

#[test]
fn short_or_borderline_speech_is_discarded_as_misfire() {
    let mut single = FrameProcessor::new(FrameOptions::default());
    assert_eq!(
        single.process(&frame(1.0), 0.8).message,
        Some(VadMessage::SpeechStart)
    );
    let mut outcome = None;
    for _ in 0..REDEMPTION_FRAMES {
        outcome = single.process(&frame(1.0), 0.1).message;
    }
    assert_eq!(outcome, Some(VadMessage::VadMisfire));
    let segment = single.end_segment();
    assert_eq!(
        segment.message, None,
        "state was already reset by the misfire"
    );

    let mut two_frames = FrameProcessor::new(FrameOptions::default());
    two_frames.process(&frame(1.0), 0.9);
    two_frames.process(&frame(1.0), 0.65);
    let mut outcome = None;
    for _ in 0..REDEMPTION_FRAMES {
        outcome = two_frames.process(&frame(1.0), 0.0).message;
    }
    assert_eq!(outcome, Some(VadMessage::VadMisfire));

    let mut middle_only = FrameProcessor::new(FrameOptions::default());
    for _ in 0..10 {
        assert_eq!(middle_only.process(&frame(1.0), 0.5).message, None);
    }
    assert!(!middle_only.is_speaking());
    assert!(middle_only.end_segment().message.is_none());
}

#[test]
fn end_segment_flushes_confirmed_speech_or_misfire() {
    let mut processor = FrameProcessor::new(FrameOptions::default());
    processor.process(&frame(1.0), 0.8);
    processor.process(&frame(2.0), 0.8);
    processor.process(&frame(3.0), 0.8);
    let segment = processor.end_segment();
    assert_eq!(segment.message, Some(VadMessage::SpeechEnd));
    assert_eq!(segment.audio.len(), 3 * FRAME_LEN);
    assert_eq!(&segment.audio[..4], &[1.0; 4]);
    assert!(!processor.is_speaking());
    assert!(processor.end_segment().audio.is_empty());

    let mut misfire = FrameProcessor::new(FrameOptions::default());
    misfire.process(&frame(1.0), 0.8);
    let segment = misfire.end_segment();
    assert_eq!(segment.message, Some(VadMessage::VadMisfire));
    assert!(segment.audio.is_empty());
}

#[test]
fn detector_rejects_short_utterances_and_flushes_on_finish() {
    let mut detector = VadDetector::default();
    let step = detector.feed_probability(&frame(1.0), 0.8);
    assert_eq!(messages(&step), vec![VadMessage::SpeechStart]);
    assert!(!step.reset_model);
    for _ in 0..2 {
        let step = detector.feed_probability(&frame(1.0), 0.8);
        assert!(step.events.is_empty());
    }

    let step = detector.finish();
    assert_eq!(messages(&step), vec![VadMessage::SpeechEnd]);
    assert!(step.reset_model);
    let event = &step.events[0];
    assert_eq!(event.audio.len(), 3 * FRAME_LEN);
    assert_eq!(event.start_ms, 0);
    assert_eq!(event.end_ms, 3 * 32);
    assert!(!detector.is_speaking());

    let mut misfire = VadDetector::default();
    misfire.feed_probability(&frame(1.0), 0.8);
    let step = misfire.finish();
    assert!(
        step.events.is_empty(),
        "a one-frame blip never emits SpeechEnd"
    );
    assert!(step.reset_model);
    assert_eq!(misfire.frame_index(), 1);
}

#[test]
fn detector_emits_timestamps_for_a_complete_utterance() {
    let mut detector = VadDetector::default();
    for _ in 0..5 {
        let step = detector.feed_probability(&frame(0.0), 0.1);
        assert!(step.events.is_empty());
    }
    let step = detector.feed_probability(&frame(1.0), 0.7);
    assert_eq!(messages(&step), vec![VadMessage::SpeechStart]);
    assert_eq!(step.events[0].start_ms, 5 * 32);
    detector.feed_probability(&frame(1.0), 0.9);
    detector.feed_probability(&frame(1.0), 0.9);

    let mut end_step = None;
    for _ in 0..REDEMPTION_FRAMES {
        let step = detector.feed_probability(&frame(1.0), 0.1);
        if !step.events.is_empty() {
            end_step = Some(step);
        }
    }
    let step = end_step.expect("redemption closes the utterance");
    assert_eq!(messages(&step), vec![VadMessage::SpeechEnd]);
    assert!(step.reset_model);
    let event = &step.events[0];
    assert_eq!(event.start_ms, 5 * 32);
    // frames 0..5 silence, speech at 5..8, redemption 8..33 -> end at frame 32 end.
    assert_eq!(event.end_ms, 33 * 32);
    assert_eq!(event.audio.len(), (5 + 3 + REDEMPTION_FRAMES) * FRAME_LEN);
    assert_eq!(detector.frame_index(), 33);
}

#[test]
fn detector_cuts_an_open_utterance_after_thirty_seconds() {
    let mut detector = VadDetector::default();
    for _ in 0..3 {
        detector.feed_probability(&frame(1.0), 0.9);
    }
    let mut cut_frame = None;
    for index in 3..1200u64 {
        let step = detector.feed_probability(&frame(1.0), 0.5);
        if !step.events.is_empty() {
            cut_frame = Some((index, step));
            break;
        }
    }
    let (index, step) = cut_frame.expect("speech is cut at the 30 s cap");
    assert_eq!(index, 937, "(937 + 1) * 32 ms = 30_016 ms > 30_000 ms");
    assert_eq!(messages(&step), vec![VadMessage::SpeechEnd]);
    assert!(step.reset_model);
    let event = &step.events[0];
    assert_eq!(event.start_ms, 0);
    assert_eq!(event.end_ms, 938 * 32);
    assert_eq!(event.audio.len() as u64, 938 * FRAME_LEN as u64);
    assert!(!detector.is_speaking());
    let after = detector.finish();
    assert!(after.events.is_empty());
    assert!(after.reset_model);
}

struct FakeModel {
    probabilities: Vec<f32>,
    position: usize,
    resets: AtomicUsize,
    seen_frames: AtomicUsize,
}

impl SpeechModel for FakeModel {
    fn speech_probability(&mut self, frame: &[f32]) -> Result<f32, VadError> {
        self.seen_frames.fetch_add(1, Ordering::SeqCst);
        let probability = self
            .probabilities
            .get(self.position)
            .copied()
            .unwrap_or(0.0);
        self.position += 1;
        if frame.len() != VAD_FRAME_SAMPLES {
            return Err(VadError::FrameSize {
                expected: VAD_FRAME_SAMPLES,
                actual: frame.len(),
            });
        }
        Ok(probability)
    }

    fn reset(&mut self) {
        self.resets.fetch_add(1, Ordering::SeqCst);
    }
}

#[test]
fn process_frame_resets_model_when_segment_closes() {
    let mut probabilities = vec![0.9, 0.9, 0.9];
    probabilities.extend(std::iter::repeat_n(0.1, REDEMPTION_FRAMES));
    let mut model = FakeModel {
        probabilities,
        position: 0,
        resets: AtomicUsize::new(0),
        seen_frames: AtomicUsize::new(0),
    };
    let mut detector = VadDetector::default();
    let silent_frame = vec![0.0f32; VAD_FRAME_SAMPLES];
    let mut saw_end = false;
    for _ in 0..(3 + REDEMPTION_FRAMES) {
        let step = detector.process_frame(&mut model, &silent_frame).unwrap();
        if messages(&step) == vec![VadMessage::SpeechEnd] {
            saw_end = true;
            assert!(step.reset_model);
        }
    }
    assert!(saw_end);
    assert_eq!(
        model.seen_frames.load(Ordering::SeqCst),
        3 + REDEMPTION_FRAMES
    );
    assert_eq!(model.resets.load(Ordering::SeqCst), 1);

    let mut short = FakeModel {
        probabilities: vec![0.9],
        position: 0,
        resets: AtomicUsize::new(0),
        seen_frames: AtomicUsize::new(0),
    };
    let mut detector = VadDetector::default();
    detector
        .process_frame(&mut short, &vec![0.0; VAD_FRAME_SAMPLES])
        .unwrap();
    let step = detector.finish();
    assert!(step.events.is_empty());
    assert!(step.reset_model);
}

#[test]
fn audio_conversion_and_clip_buffering_match_call_format() {
    let pcm: Vec<u8> = [0i16, 16384, -16384, 32767, -32767]
        .iter()
        .flat_map(|sample| sample.to_le_bytes())
        .collect();
    let floats = pcm_to_f32(&pcm);
    assert_eq!(floats.len(), 5);
    assert_eq!(floats[0], 0.0);
    assert!((floats[1] - 0.5).abs() < 1e-4);
    assert!((floats[2] + 0.5).abs() < 1e-4);
    assert!((floats[3] - 0.99997).abs() < 1e-4);
    assert!((floats[4] + 0.99997).abs() < 1e-4);
    let roundtrip = f32_to_pcm16(&floats);
    let roundtrip_samples: Vec<i16> = roundtrip
        .chunks_exact(2)
        .map(|pair| i16::from_le_bytes([pair[0], pair[1]]))
        .collect();
    assert_eq!(
        roundtrip_samples,
        vec![0, 16384, -16384, 32766, -32766],
        "the baseline maps PCM / 32768 and back with * 32767"
    );
    assert_eq!(pcm_to_f32(&i16::MIN.to_le_bytes()), vec![-1.0]);
    assert_eq!(
        pcm_to_f32(&pcm[..3]).len(),
        1,
        "trailing odd byte is ignored"
    );
    let clamped = f32_to_pcm16(&[2.0, -2.0]);
    assert_eq!(&clamped[..2], &32767i16.to_le_bytes());
    assert_eq!(&clamped[2..], &(-32767i16).to_le_bytes());

    let wrapped = wav(&pcm);
    assert_eq!(&wrapped[..4], b"RIFF");
    assert_eq!(&wrapped[8..12], b"WAVE");
    assert_eq!(wrapped.len(), 44 + pcm.len());
    assert_eq!(
        u32::from_le_bytes(wrapped[24..28].try_into().unwrap()),
        16_000
    );
    assert_eq!(
        u32::from_le_bytes(wrapped[40..44].try_into().unwrap()),
        pcm.len() as u32
    );

    let mut clips: Vec<Vec<u8>> = Vec::new();
    add_clip(&mut clips, &[0u8; 100]);
    assert!(clips.is_empty(), "clips shorter than 250 ms are ignored");
    let quarter_second = SAMPLE_RATE * 2 / 4;
    add_clip(&mut clips, &vec![1u8; quarter_second]);
    add_clip(&mut clips, &vec![2u8; quarter_second]);
    assert_eq!(clips.len(), 1);
    assert_eq!(clips[0].len(), quarter_second * 2);
    let thirty_seconds = PENDING_MIC_BYTES;
    add_clip(&mut clips, &vec![3u8; thirty_seconds]);
    assert_eq!(clips.len(), 2);
    assert_eq!(clips[1].len(), thirty_seconds);
    add_clip(&mut clips, &vec![4u8; quarter_second]);
    assert_eq!(clips.len(), 3, "a full 30 s clip starts a new one");
}
