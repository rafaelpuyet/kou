//! Starts in-app calls through the gateway's invitation queue when it is bound.
use std::sync::Arc;

use futures_util::future::BoxFuture;

use crate::gateway::call::InviteRequest;
use crate::gateway::call::channel::VoiceChannel;
use crate::tools::call::{CallOutcome, StartCall};

use super::gateway::GatewayBinding;

fn call_outcome(id: Option<String>, answered: bool, reason: Option<String>) -> CallOutcome {
    CallOutcome {
        id,
        answered,
        reason,
        channel: None,
        instruction: None,
    }
}

pub struct GatewayCallStarter {
    binding: GatewayBinding,
}

impl GatewayCallStarter {
    pub fn new(binding: GatewayBinding) -> Self {
        GatewayCallStarter { binding }
    }
}

impl StartCall for GatewayCallStarter {
    fn start<'a>(
        &'a self,
        reason: &'a str,
        context: Option<&'a str>,
        initiator: &'a str,
        chat_session_id: Option<&'a str>,
        owner: Option<Arc<VoiceChannel>>,
    ) -> BoxFuture<'a, Result<CallOutcome, String>> {
        let binding = self.binding.clone();
        let reason = reason.to_owned();
        let context = context.map(str::to_owned);
        let initiator = initiator.to_owned();
        let chat_session_id = chat_session_id.map(str::to_owned);
        Box::pin(async move {
            let Some(state) = binding.state() else {
                return Ok(call_outcome(
                    None,
                    false,
                    Some("The push channel is unavailable.".to_owned()),
                ));
            };
            if state.calls.status("").busy {
                return Ok(call_outcome(
                    None,
                    false,
                    Some("The user is already in an in-app call.".to_owned()),
                ));
            }
            if state
                .devices
                .active_device_ids()
                .is_some_and(|ids| ids.is_empty())
            {
                return Ok(call_outcome(
                    None,
                    false,
                    Some("No device is available for an in-app call.".to_owned()),
                ));
            }
            let mut request = InviteRequest::new(reason, initiator);
            request.owner = owner;
            if let Some(context) = context {
                request = request.with_context(context);
            }
            if let Some(session_id) = chat_session_id
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                request = request.with_session(session_id);
            }
            let result = state.calls.invites().request(request).await;
            Ok(call_outcome(result.id, result.answered, result.reason))
        })
    }
}

pub fn start_call(binding: GatewayBinding) -> Arc<dyn StartCall> {
    Arc::new(GatewayCallStarter::new(binding))
}
