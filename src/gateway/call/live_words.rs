//! Where the words of a call go: into the run that has the call, or into a new one.
use std::sync::Arc;

use super::call_mode::CallCut;
use super::channel::Speech;
use super::live_reply::SpokenReply;
use super::live_types::{BoxFuture, CallResponder, CallTurnRequest, ReplySink};

/// Speech joins the run that already has the call, or opens one.
pub(super) fn say(
    responder: &dyn CallResponder,
    request: CallTurnRequest,
    sink: Arc<dyn ReplySink>,
    owned: bool,
) -> BoxFuture<'static, Result<String, String>> {
    let joined = request
        .voice
        .clone()
        .filter(|voice| owned || voice.connected());
    let Some(voice) = joined else {
        return responder.respond(request, sink);
    };
    let spoken = voice.receive(Speech {
        text: request.text,
        note: request.note,
        call_id: request.call_id,
        abort: request.abort,
        sink,
    });
    Box::pin(async move { spoken.await.map(|()| String::new()) })
}

/// After a lost connection the agent goes on in the chat with what was said and what was not
/// heard.
pub(super) struct HandOver {
    pub request: CallTurnRequest,
    pub responder: Arc<dyn CallResponder>,
    pub sink: Arc<dyn ReplySink>,
    pub owned: bool,
    pub reply: SpokenReply,
    pub epoch: u64,
    pub mid_sentence: bool,
}

impl HandOver {
    pub async fn run(self, said: String) {
        let Some(voice) = self.request.voice.clone() else {
            return;
        };
        let sentence = self.mid_sentence && !said.is_empty();
        if !said.is_empty() {
            let request = CallTurnRequest {
                text: said,
                ..self.request
            };
            let spoken = say(self.responder.as_ref(), request, self.sink, self.owned);
            tokio::spawn(async move {
                if let Err(error) = spoken.await {
                    crate::log_warn!("[call] last words not answered: {error}");
                }
            });
        }
        let unheard = Some(self.reply.unheard().await).filter(|text| !text.is_empty());
        voice.close("lost", &CallCut { sentence, unheard });
        self.reply.drop_epoch(self.epoch);
    }
}
