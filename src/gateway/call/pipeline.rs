//! A live call pipeline wired to injected transcription, agent response and speech synthesis.
use std::sync::Arc;

use super::invites::InviteIdentity;
use super::live_session::LiveCallSession;
use super::live_types::{CallServices, LiveCallOptions};
use super::{CallInfo, CallPipeline, CallSession};

#[derive(Clone)]
pub struct LiveCallPipeline {
    options: Arc<LiveCallOptions>,
}

impl LiveCallPipeline {
    pub fn new(options: LiveCallOptions) -> Self {
        LiveCallPipeline {
            options: Arc::new(options),
        }
    }

    pub fn options(&self) -> &LiveCallOptions {
        &self.options
    }
}

impl CallPipeline for LiveCallPipeline {
    fn open(&self, call: &CallInfo) -> Box<dyn CallSession> {
        Box::new(LiveCallSession::new(call, Arc::clone(&self.options), None))
    }

    fn open_invited(&self, call: &CallInfo, invite: &InviteIdentity) -> Box<dyn CallSession> {
        Box::new(LiveCallSession::new(
            call,
            Arc::clone(&self.options),
            Some(invite.clone()),
        ))
    }

    fn services(&self) -> Option<CallServices> {
        Some(CallServices {
            transcriber: Arc::clone(&self.options.transcriber),
            responder: Arc::clone(&self.options.responder),
            speaker: Arc::clone(&self.options.speaker),
        })
    }

    fn voice_ready(&self) -> bool {
        self.options.warm_voice.is_none()
    }
}
