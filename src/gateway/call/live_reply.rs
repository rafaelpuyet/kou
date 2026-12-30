//! Says a reply sentence by sentence and knows which ones the person has heard, so a noise
//! only pauses it.
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use tokio::sync::{mpsc, oneshot};

use super::live_audio::wav_ms;
use super::live_types::CallSpeaker;
use crate::gateway::devices::now_ms;

/// The end of a sentence reaches the person a little after it is sent.
const PLAYBACK_MARGIN_MS: f64 = 300.0;

#[derive(Debug)]
pub(crate) enum ReplyEvent {
    Audio { epoch: u64, audio: Vec<u8> },
    Failed { epoch: u64 },
    Idle { epoch: u64 },
}

enum Command {
    Say { epoch: u64, text: String },
    Pause { at: f64 },
    Hold { at: f64 },
    Resume,
    Release,
    Drop { epoch: u64 },
    Unheard { reply: oneshot::Sender<String> },
}

#[derive(Clone)]
struct Sentence {
    id: u64,
    text: String,
    ends_at: f64,
}

#[derive(Clone)]
pub(crate) struct SpokenReply {
    tx: mpsc::UnboundedSender<Command>,
}

impl SpokenReply {
    pub fn spawn(
        speaker: Arc<dyn CallSpeaker>,
        limit_ms: Arc<AtomicU64>,
        out: mpsc::UnboundedSender<ReplyEvent>,
    ) -> Self {
        let (tx, rx) = mpsc::unbounded_channel();
        tokio::spawn(run(rx, speaker, limit_ms, out));
        SpokenReply { tx }
    }

    pub fn say(&self, epoch: u64, text: String) {
        let _ = self.tx.send(Command::Say { epoch, text });
    }

    pub fn pause(&self, at_ms: i64) {
        let _ = self.tx.send(Command::Pause { at: at_ms as f64 });
    }

    pub fn hold(&self, at_ms: i64) {
        let _ = self.tx.send(Command::Hold { at: at_ms as f64 });
    }

    pub fn resume(&self) {
        let _ = self.tx.send(Command::Resume);
    }

    pub fn release(&self) {
        let _ = self.tx.send(Command::Release);
    }

    /// What the person has not heard, once held.
    pub async fn unheard(&self) -> String {
        let (reply, text) = oneshot::channel();
        let _ = self.tx.send(Command::Unheard { reply });
        text.await.unwrap_or_default()
    }

    pub fn drop_epoch(&self, epoch: u64) {
        let _ = self.tx.send(Command::Drop { epoch });
    }
}

fn requeue(sent: &mut Vec<Sentence>, waiting: &mut Vec<Sentence>, at: f64) {
    let mut kept: Vec<Sentence> = sent
        .drain(..)
        .filter(|sentence| sentence.ends_at + PLAYBACK_MARGIN_MS > at)
        .collect();
    kept.append(waiting);
    *waiting = kept;
}

async fn run(
    mut rx: mpsc::UnboundedReceiver<Command>,
    speaker: Arc<dyn CallSpeaker>,
    limit_ms: Arc<AtomicU64>,
    out: mpsc::UnboundedSender<ReplyEvent>,
) {
    let mut waiting: Vec<Sentence> = Vec::new();
    let mut sent: Vec<Sentence> = Vec::new();
    let mut paused = false;
    let mut held = false;
    let mut epoch = 0u64;
    let mut next_id = 1u64;
    let mut in_flight: Option<u64> = None;
    let (done_tx, mut done_rx) = mpsc::unbounded_channel::<(u64, Result<Vec<u8>, String>)>();

    loop {
        if in_flight.is_none() && !paused && !held && !waiting.is_empty() {
            let sentence = waiting[0].clone();
            let speaker = Arc::clone(&speaker);
            let done_tx = done_tx.clone();
            in_flight = Some(sentence.id);
            let limit = Duration::from_millis(limit_ms.load(Ordering::Relaxed));
            tokio::spawn(async move {
                let result = match tokio::time::timeout(limit, speaker.speak(sentence.text)).await {
                    Ok(result) => result,
                    Err(_) => Err("Voice preparation timed out".to_owned()),
                };
                let _ = done_tx.send((sentence.id, result));
            });
        }
        tokio::select! {
            biased;
            command = rx.recv() => {
                let Some(command) = command else { return; };
                match command {
                    Command::Say { epoch: say_epoch, text } => {
                        if say_epoch != epoch { continue; }
                        waiting.push(Sentence { id: next_id, text, ends_at: 0.0 });
                        next_id += 1;
                    }
                    Command::Pause { at } => {
                        paused = true;
                        requeue(&mut sent, &mut waiting, at);
                    }
                    Command::Hold { at } => {
                        requeue(&mut sent, &mut waiting, at);
                        paused = false;
                        held = true;
                    }
                    Command::Resume => paused = false,
                    Command::Unheard { reply } => {
                        let left: Vec<&str> =
                            waiting.iter().map(|sentence| sentence.text.as_str()).collect();
                        let _ = reply.send(left.join(" "));
                    }
                    Command::Release => held = false,
                    Command::Drop { epoch: new_epoch } => {
                        waiting.clear();
                        sent.clear();
                        paused = false;
                        held = false;
                        in_flight = None;
                        epoch = new_epoch;
                    }
                }
            }
            result = done_rx.recv(), if in_flight.is_some() => {
                let Some((id, result)) = result else { continue; };
                if in_flight != Some(id) { continue; }
                in_flight = None;
                match result {
                    Ok(audio) => {
                        if paused || held { continue; }
                        let Some(position) = waiting.iter().position(|sentence| sentence.id == id) else {
                            continue;
                        };
                        if position != 0 { continue; }
                        let sentence = waiting.remove(0);
                        let now = now_ms() as f64;
                        let previous = sent.last().map(|sentence| sentence.ends_at).unwrap_or(0.0);
                        let ends_at = now.max(previous) + wav_ms(&audio);
                        sent.retain(|sentence| sentence.ends_at + PLAYBACK_MARGIN_MS > now);
                        sent.push(Sentence { id, text: sentence.text, ends_at });
                        let _ = out.send(ReplyEvent::Audio { epoch, audio });
                    }
                    Err(error) => {
                        crate::log_warn!("[call] synthesis failed: {error}");
                        if let Some(position) = waiting.iter().position(|sentence| sentence.id == id) {
                            waiting.remove(position);
                        }
                        let _ = out.send(ReplyEvent::Failed { epoch });
                    }
                }
                if waiting.is_empty() {
                    let _ = out.send(ReplyEvent::Idle { epoch });
                }
            }
        }
    }
}
