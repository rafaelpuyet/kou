//! Agent replies, spoken messages and the table of what happened during the call.
use std::sync::atomic::Ordering;

use base64::Engine;
use kou_protocol::common::SaidRole;
use kou_protocol::{CallLiveServerEvent, CallMessage, CallTurn, ToolRole, WavFormat};

use super::super::live_reply::ReplyEvent;
use super::super::live_shared::Internal;
use super::super::on_screen::on_screen_phrase;
use super::LiveCallSession;
use crate::gateway::devices::now_ms;
use crate::llm::messages::clean_spoken_text;
use crate::tools::send_message::is_silent_text;
use crate::voice::spoken_text::spoken_text;

impl LiveCallSession {
    pub(super) fn utter(&mut self, id: &str, text: &str, out: &mut Vec<CallLiveServerEvent>) {
        let at = now_ms();
        out.push(CallLiveServerEvent::MessageStart {
            id: id.to_owned(),
            at,
        });
        out.push(CallLiveServerEvent::Text {
            id: id.to_owned(),
            delta: text.to_owned(),
            at,
        });
        let (sentences, rest) = super::super::sentences::take_sentences(text, 240);
        for sentence in sentences.into_iter().chain(std::iter::once(rest)) {
            let spoken = spoken_text(&sentence);
            if !spoken.is_empty() {
                self.reply.say(self.reply_epoch, spoken);
                self.reply_active = true;
            }
        }
        out.push(CallLiveServerEvent::Message {
            id: id.to_owned(),
            text: text.to_owned(),
            at,
        });
        self.keep(CallTurn::Said {
            role: SaidRole::Assistant,
            text: text.to_owned(),
            at,
        });
    }

    fn deliver(&mut self, reply: &str, out: &mut Vec<CallLiveServerEvent>) {
        let clean = clean_spoken_text(reply, true);
        if clean.is_empty() || is_silent_text(&clean) {
            return;
        }
        let Some(current) = self.current.as_ref() else {
            return;
        };
        let id = format!("{}:{}", current.number, current.messages.len() + 1);
        self.utter(&id, &clean, out);
        if let Some(current) = self.current.as_mut() {
            current.messages.push(CallMessage { id, text: clean });
        }
    }

    pub(super) fn maybe_finish_turn(&mut self, out: &mut Vec<CallLiveServerEvent>) {
        let ready = self
            .current
            .as_ref()
            .is_some_and(|current| current.finished)
            && !self.reply_active;
        if !ready {
            return;
        }
        let Some(current) = self.current.take() else {
            return;
        };
        let text = current
            .messages
            .last()
            .map(|message| message.text.clone())
            .unwrap_or_default();
        out.push(CallLiveServerEvent::Done {
            text,
            messages: current.messages,
        });
    }

    fn empty_transcript(&mut self, failure: String, out: &mut Vec<CallLiveServerEvent>) {
        if self.not_speech() {
            out.push(CallLiveServerEvent::SpeechDiscarded);
        } else {
            out.push(CallLiveServerEvent::Error { message: failure });
        }
    }

    pub(super) fn handle_internal(
        &mut self,
        internal: Internal,
        out: &mut Vec<CallLiveServerEvent>,
    ) {
        match internal {
            Internal::Transcript { my, result } => {
                if self.ended || my != self.heard {
                    return;
                }
                let text = match result {
                    Ok(text) => text,
                    Err(error) => {
                        crate::log_warn!("[call] transcription failed: {error}");
                        self.empty_transcript(error, out);
                        return;
                    }
                };
                let said = text.trim().to_owned();
                if said.is_empty() {
                    self.empty_transcript("speech was not understood".to_owned(), out);
                    return;
                }
                self.transcribing = None;
                crate::log_info!("[call] transcript {} chars", said.chars().count());
                let at = now_ms();
                out.push(CallLiveServerEvent::Transcript {
                    text: said.clone(),
                    at,
                });
                self.keep(CallTurn::Said {
                    role: SaidRole::User,
                    text: said.clone(),
                    at,
                });
                self.respond(&said, false);
            }
            Internal::VoiceWarm(Ok(())) => {
                self.voice_limit
                    .store(self.opts.voice_limit_ms, Ordering::Relaxed);
                out.push(CallLiveServerEvent::VoiceReady);
            }
            Internal::VoiceWarm(Err(error)) => {
                crate::log_warn!("[call] voice warm failed: {error}")
            }
            Internal::Announce(kind) => {
                let language = self.opts.language.as_ref().map(|language| language());
                let phrase = on_screen_phrase(kind, language.as_deref().unwrap_or("en"));
                self.announced += 1;
                self.utter(&format!("screen:{}", self.announced), phrase, out);
            }
            Internal::AgentMessage { turn, text } => {
                if self
                    .current
                    .as_ref()
                    .is_some_and(|current| current.id == turn && !current.abort.is_aborted())
                {
                    self.deliver(&text, out);
                }
            }
            Internal::Tool { turn, tool, detail } => {
                if self
                    .current
                    .as_ref()
                    .is_some_and(|current| current.id == turn && !current.abort.is_aborted())
                {
                    let at = now_ms();
                    out.push(CallLiveServerEvent::Tool {
                        tool: tool.clone(),
                        detail: detail.clone(),
                        at,
                    });
                    self.keep(CallTurn::Tool {
                        role: ToolRole::Tool,
                        text: String::new(),
                        tool,
                        detail,
                        at,
                    });
                }
            }
            Internal::TurnResult { turn, result } => {
                let active = self
                    .current
                    .as_ref()
                    .is_some_and(|current| current.id == turn && !current.abort.is_aborted());
                if !active {
                    return;
                }
                match result {
                    Ok(final_text) => {
                        let empty = self
                            .current
                            .as_ref()
                            .is_some_and(|current| current.messages.is_empty());
                        if empty {
                            self.deliver(&final_text, out);
                        }
                        if let Some(current) = self.current.as_mut() {
                            current.finished = true;
                        }
                        self.maybe_finish_turn(out);
                    }
                    Err(error) => {
                        out.push(CallLiveServerEvent::Error { message: error });
                        self.current = None;
                    }
                }
            }
            Internal::Reply(event) => match event {
                ReplyEvent::Audio { epoch, audio } => {
                    if self.ended || epoch != self.reply_epoch {
                        return;
                    }
                    self.shared.record_voice(&audio, now_ms());
                    let data = base64::engine::general_purpose::STANDARD.encode(&audio);
                    out.push(CallLiveServerEvent::Audio {
                        format: WavFormat::Wav,
                        data,
                    });
                }
                ReplyEvent::Failed { epoch } => {
                    if !self.ended && epoch == self.reply_epoch {
                        out.push(CallLiveServerEvent::Error {
                            message: "The reply could not be played. It is available as text."
                                .to_owned(),
                        });
                    }
                }
                ReplyEvent::Idle { epoch } => {
                    if epoch == self.reply_epoch {
                        self.reply_active = false;
                        self.maybe_finish_turn(out);
                    }
                }
            },
        }
    }
}
