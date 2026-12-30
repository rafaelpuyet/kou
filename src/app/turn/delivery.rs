//! Outgoing delivery for a turn: bubbles, reactions and silence.
use std::sync::Arc;

use futures_util::future::BoxFuture;

use crate::gateway::turn::TurnRequest;
use crate::tools::send_message::DeliveryBubble;

use super::events;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeliveryStatus {
    Delivered,
    Queued,
    Failed,
}

pub trait TurnDelivery: Send + Sync {
    fn deliver<'a>(
        &'a self,
        turn: &'a TurnRequest,
        bubbles: &'a [DeliveryBubble],
        reply_to: Option<u64>,
    ) -> BoxFuture<'a, DeliveryStatus>;

    fn react<'a>(
        &'a self,
        _turn: &'a TurnRequest,
        _message_id: u64,
        _emoji: &'a str,
    ) -> BoxFuture<'a, DeliveryStatus> {
        Box::pin(async { DeliveryStatus::Failed })
    }
}

/// Default delivery: every bubble becomes a permanent message event.
#[derive(Debug, Default)]
pub struct EventStoreDelivery;

impl TurnDelivery for EventStoreDelivery {
    fn deliver<'a>(
        &'a self,
        turn: &'a TurnRequest,
        bubbles: &'a [DeliveryBubble],
        reply_to: Option<u64>,
    ) -> BoxFuture<'a, DeliveryStatus> {
        Box::pin(async move {
            for bubble in bubbles {
                if events::message(turn, &bubble.text, &bubble.media, reply_to).is_err() {
                    return DeliveryStatus::Failed;
                }
            }
            DeliveryStatus::Delivered
        })
    }

    fn react<'a>(
        &'a self,
        turn: &'a TurnRequest,
        message_id: u64,
        emoji: &'a str,
    ) -> BoxFuture<'a, DeliveryStatus> {
        Box::pin(async move {
            match events::reaction(turn, message_id, emoji) {
                Ok(_) => DeliveryStatus::Delivered,
                Err(_) => DeliveryStatus::Failed,
            }
        })
    }
}

pub fn default_delivery() -> Arc<dyn TurnDelivery> {
    Arc::new(EventStoreDelivery)
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct DeliveryState {
    pub used: bool,
    pub silent: bool,
    pub attempted: bool,
}

impl DeliveryState {
    pub fn closed(&self) -> bool {
        self.used || self.silent
    }

    pub fn flags(&self) -> crate::session::TurnDeliveryFlags {
        crate::session::TurnDeliveryFlags {
            used: self.used,
            silent: self.silent,
            attempted: self.attempted.then_some(true),
        }
    }
}
