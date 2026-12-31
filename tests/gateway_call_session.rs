//! Direct call session flows: mute ends an utterance, interrupt cuts the turn and noise expires.
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use kou::gateway::call::channel::{Speech, VoiceChannel};
use kou::gateway::call::live_audio::wav;
use kou::gateway::call::{
    CallInfo, CallPipeline, CallResponder, CallSession, CallSpeaker, CallTranscriber,
    CallTurnRequest, EnergyDetectorFactory, LiveCallOptions, LiveCallPipeline, ReplySink,
    new_call_id,
};
use kou::util::cancel::TurnCancellation;
use kou_protocol::{CallEnding, CallLiveServerEvent, ClientEventName};

struct FixedTranscriber;

impl CallTranscriber for FixedTranscriber {
    fn transcribe(
        &self,
        _wav: Vec<u8>,
        _name: String,
    ) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send>> {
        Box::pin(async { Ok("hola".to_owned()) })
    }
}

struct FixedSpeaker(Vec<u8>);

impl CallSpeaker for FixedSpeaker {
    fn speak(
        &self,
        _text: String,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<u8>, String>> + Send>> {
        let audio = self.0.clone();
        Box::pin(async move { Ok(audio) })
    }
}

struct Responder {
    wait_abort: bool,
}

impl CallResponder for Responder {
    fn respond(
        &self,
        request: CallTurnRequest,
        sink: Arc<dyn ReplySink>,
    ) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send>> {
        let wait_abort = self.wait_abort;
        Box::pin(async move {
            if wait_abort {
                request.abort.cancelled().await;
                return Err("interrupted".to_owned());
            }
            sink.message("Fine.");
            Ok(String::new())
        })
    }
}

fn session(wait_abort: bool) -> Box<dyn CallSession> {
    let mut options = LiveCallOptions::new(
        Arc::new(FixedTranscriber),
        Arc::new(FixedSpeaker(wav(&vec![0u8; 6400]))),
        Arc::new(Responder { wait_abort }),
    );
    options.detector = Arc::new(EnergyDetectorFactory { threshold: 0.02 });
    LiveCallPipeline::new(options).open(&CallInfo {
        id: new_call_id(),
        device: "phone".to_owned(),
        session_id: Some("kou".to_owned()),
    })
}

fn speech_frames(frames: usize) -> Vec<u8> {
    let mut pcm = Vec::with_capacity(frames * 1024);
    for index in 0..frames * 512 {
        let sample: i16 = if index % 2 == 0 { 8000 } else { -8000 };
        pcm.extend_from_slice(&sample.to_le_bytes());
    }
    pcm
}

fn silence_frames(frames: usize) -> Vec<u8> {
    vec![0u8; frames * 1024]
}

async fn drain_until(
    session: &mut Box<dyn CallSession>,
    seen: &mut Vec<CallLiveServerEvent>,
    done: impl Fn(&[CallLiveServerEvent]) -> bool,
) {
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        seen.extend(session.poll());
        if done(seen) {
            return;
        }
        assert!(Instant::now() < deadline, "timed out, saw {seen:?}");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

#[tokio::test]
async fn mute_interrupt_and_tentative_speech() {
    let mut call = session(false);
    let _ = call.start();
    let events = call.audio(&speech_frames(10));
    assert!(
        events
            .iter()
            .any(|event| matches!(event, CallLiveServerEvent::SpeechStart))
    );
    let mute = call.client_event(ClientEventName::Mute);
    assert!(
        mute.iter()
            .any(|event| matches!(event, CallLiveServerEvent::SpeechEnd))
    );
    let mut seen = Vec::new();
    drain_until(&mut call, &mut seen, |events| {
        events
            .iter()
            .any(|event| matches!(event, CallLiveServerEvent::Done { .. }))
    })
    .await;
    assert!(seen.iter().any(|event| matches!(event,
        CallLiveServerEvent::Transcript { text, .. } if text == "hola")));
    assert!(seen.iter().any(|event| matches!(event,
        CallLiveServerEvent::Done { text, .. } if text == "Fine.")));
    call.close(CallEnding::Hangup);

    let mut call = session(true);
    let _ = call.start();
    let mut pcm = speech_frames(8);
    pcm.extend_from_slice(&silence_frames(40));
    let mut seen = Vec::new();
    call.audio(&pcm)
        .into_iter()
        .for_each(|event| seen.push(event));
    drain_until(&mut call, &mut seen, |events| {
        events
            .iter()
            .any(|event| matches!(event, CallLiveServerEvent::Transcript { .. }))
    })
    .await;
    let interrupted = call.client_event(ClientEventName::Interrupt);
    assert!(
        interrupted
            .iter()
            .any(|event| matches!(event, CallLiveServerEvent::Interrupted))
    );
    tokio::time::sleep(Duration::from_millis(120)).await;
    let after = call.poll();
    assert!(
        !after
            .iter()
            .any(|event| matches!(event, CallLiveServerEvent::Done { .. }))
    );
    call.close(CallEnding::Hangup);

    let mut call = session(false);
    let _ = call.start();
    let first = call.audio(&speech_frames(1));
    assert!(
        first
            .iter()
            .any(|event| matches!(event, CallLiveServerEvent::SpeechPending))
    );
    tokio::time::sleep(Duration::from_millis(400)).await;
    let discarded = call.poll();
    assert!(
        discarded
            .iter()
            .any(|event| matches!(event, CallLiveServerEvent::SpeechDiscarded))
    );
    assert!(call.audio(&silence_frames(10)).is_empty());
    call.close(CallEnding::Hangup);
}

/// Hands every call to its channel, as the chat does.
#[derive(Default)]
struct Joined(Mutex<Vec<(String, Arc<VoiceChannel>)>>);

impl CallResponder for Joined {
    fn respond(
        &self,
        request: CallTurnRequest,
        sink: Arc<dyn ReplySink>,
    ) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send>> {
        let voice = request.voice.expect("a live call brings its channel");
        self.0
            .lock()
            .unwrap()
            .push((request.text.clone(), voice.clone()));
        let spoken = voice.receive(Speech {
            text: request.text,
            note: request.note,
            call_id: request.call_id,
            abort: request.abort,
            sink,
        });
        Box::pin(async move { spoken.await.map(|()| String::new()) })
    }
}

#[tokio::test]
async fn a_lost_call_gives_the_agent_the_cut_sentence() {
    let responder = Arc::new(Joined::default());
    let mut options = LiveCallOptions::new(
        Arc::new(FixedTranscriber),
        Arc::new(FixedSpeaker(wav(&vec![0u8; 320_000]))),
        responder.clone(),
    );
    options.detector = Arc::new(EnergyDetectorFactory { threshold: 0.02 });
    let mut call = LiveCallPipeline::new(options).open(&CallInfo {
        id: new_call_id(),
        device: "phone".to_owned(),
        session_id: Some("kou".to_owned()),
    });
    let _ = call.start();
    let _ = call.audio(&speech_frames(10));
    call.pause();
    call.close(CallEnding::Interrupted);

    let deadline = Instant::now() + Duration::from_secs(3);
    let (text, voice) = loop {
        let opened = responder.0.lock().unwrap().first().cloned();
        if let Some((text, voice)) = opened
            && voice.closed()
        {
            break (text, voice);
        }
        assert!(
            Instant::now() < deadline,
            "the last words were not handed over"
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    };
    assert_eq!(text, "hola");
    let prompt = voice
        .drive(
            &text,
            &TurnCancellation::new(),
            &|_| {},
            String::new,
            |step| async move { Ok::<_, String>(step.text()) },
        )
        .await
        .unwrap();
    assert!(prompt.starts_with("hola"), "{prompt}");
    assert!(prompt.contains("The connection was lost"), "{prompt}");
    assert!(
        prompt.contains("last sentence may be incomplete"),
        "{prompt}"
    );
}
