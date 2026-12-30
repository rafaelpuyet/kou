//! Shared delivery references for `send_message`: sender, reaction and per-run target state.
use std::sync::{Arc, Mutex};

use futures_util::future::BoxFuture;
use serde::Serialize;

use super::DeliveryBubble;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, serde::Deserialize)]
pub struct DeliveryButton {
    pub text: String,
    pub callback_data: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChannelDelivery {
    Delivered,
    Failed,
    Queued,
}

pub trait ChannelSender: Send + Sync {
    fn send_text<'a>(
        &'a self,
        _text: &'a str,
        _buttons: Option<&'a [DeliveryButton]>,
        _reply_to: Option<u64>,
    ) -> BoxFuture<'a, Option<ChannelDelivery>> {
        Box::pin(async { None })
    }

    fn send_bubbles<'a>(
        &'a self,
        _bubbles: &'a [DeliveryBubble],
        _reply_to: Option<u64>,
    ) -> BoxFuture<'a, Option<ChannelDelivery>> {
        Box::pin(async { None })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendResult {
    pub delivered: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub index: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub silent: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queued: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub staged: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

impl SendResult {
    pub fn delivered() -> Self {
        SendResult {
            delivered: true,
            reason: None,
            index: None,
            silent: None,
            queued: None,
            staged: None,
            note: None,
        }
    }

    pub fn failure(reason: impl Into<String>) -> Self {
        SendResult {
            delivered: false,
            reason: Some(reason.into()),
            index: None,
            silent: None,
            queued: None,
            staged: None,
            note: None,
        }
    }

    pub fn failure_at(index: usize, reason: impl Into<String>) -> Self {
        let mut result = SendResult::failure(reason);
        result.index = Some(index);
        result
    }

    pub fn silent() -> Self {
        SendResult {
            delivered: false,
            reason: None,
            index: None,
            silent: Some(true),
            queued: None,
            staged: None,
            note: None,
        }
    }

    pub fn queued() -> Self {
        SendResult {
            delivered: false,
            reason: None,
            index: None,
            silent: None,
            queued: Some(true),
            staged: None,
            note: None,
        }
    }

    pub fn note(note: impl Into<String>) -> Self {
        SendResult {
            delivered: false,
            reason: None,
            index: None,
            silent: None,
            queued: None,
            staged: None,
            note: Some(note.into()),
        }
    }
}

#[derive(Debug, Default)]
struct SendState {
    used: bool,
    silent: bool,
    attempted: bool,
    staged_text: Option<String>,
    context: Option<String>,
}

#[derive(Clone, Default)]
pub struct SendRef {
    state: Arc<Mutex<SendState>>,
    sender: Option<Arc<dyn ChannelSender>>,
    on_change: Option<Arc<dyn Fn() + Send + Sync>>,
}

impl SendRef {
    pub fn new(sender: Arc<dyn ChannelSender>) -> Self {
        SendRef {
            state: Arc::new(Mutex::new(SendState::default())),
            sender: Some(sender),
            on_change: None,
        }
    }

    pub fn silent_channel() -> Self {
        SendRef::default()
    }

    pub fn with_on_change(mut self, on_change: Arc<dyn Fn() + Send + Sync>) -> Self {
        self.on_change = Some(on_change);
        self
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, SendState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn notify(&self) {
        if let Some(on_change) = &self.on_change {
            on_change();
        }
    }

    pub fn used(&self) -> bool {
        self.lock().used
    }

    pub fn silent(&self) -> bool {
        self.lock().silent
    }

    pub fn attempted(&self) -> bool {
        self.lock().attempted
    }

    pub fn staged_text(&self) -> Option<String> {
        self.lock().staged_text.clone()
    }

    pub fn context(&self) -> Option<String> {
        self.lock().context.clone()
    }

    pub fn has_sender(&self) -> bool {
        self.sender.is_some()
    }

    pub fn sender(&self) -> Option<Arc<dyn ChannelSender>> {
        self.sender.clone()
    }

    pub fn set_attempted(&self, value: bool) {
        self.lock().attempted = value;
        self.notify();
    }

    pub fn set_used(&self, value: bool) {
        self.lock().used = value;
        self.notify();
    }

    pub fn set_silent(&self, value: bool) {
        self.lock().silent = value;
        self.notify();
    }

    pub fn stage(&self, text: &str, context: Option<&str>, silent: bool) {
        {
            let mut state = self.lock();
            let staged = match state.staged_text.take() {
                Some(previous) if !previous.is_empty() => format!("{previous}\n\n{text}"),
                _ => text.to_owned(),
            };
            state.staged_text = Some(staged);
            if let Some(context) = context.filter(|value| !value.is_empty()) {
                let joined = match state.context.take() {
                    Some(previous) if !previous.is_empty() => format!("{previous}\n{context}"),
                    _ => context.to_owned(),
                };
                state.context = Some(joined);
            }
            state.silent = silent;
            state.used = !silent;
        }
        self.notify();
    }
}

#[derive(Clone, Default)]
pub struct ReactRef {
    reactor: Option<Arc<dyn Reactor>>,
}

pub trait Reactor: Send + Sync {
    fn react<'a>(&'a self, message_id: u64, emoji: &'a str) -> BoxFuture<'a, Result<(), String>>;
}

impl ReactRef {
    pub fn new(reactor: Arc<dyn Reactor>) -> Self {
        ReactRef {
            reactor: Some(reactor),
        }
    }

    pub fn none() -> Self {
        ReactRef::default()
    }

    pub async fn react(&self, message_id: u64, emoji: &str) -> Option<Result<(), String>> {
        match &self.reactor {
            Some(reactor) => Some(reactor.react(message_id, emoji).await),
            None => None,
        }
    }
}
