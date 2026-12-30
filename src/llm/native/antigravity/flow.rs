use std::sync::Arc;

use serde_json::{Value, json};
use tokio::sync::watch;

use super::super::antigravity_history::earlier_conversation;
use super::super::antigravity_prompt::{conversation_of, prompt_of};
use super::super::client::{
    FinishReason, NativeClientId, NativeFailure, NativeToolResult, native_error,
};
use super::model::{OWN_TOOL, READY_MS, Tokens, UNRESTRICTED};
use super::program::AntigravityProgram;
use super::session::{Replay, Shared};
use crate::llm::native::claude_history::Turn;
use crate::llm::stream::StreamError;

impl Shared {
    pub(super) fn spawn_prompt(
        self: &Arc<Self>,
        prompt: Vec<Value>,
        before: Option<watch::Receiver<bool>>,
        results: Vec<NativeToolResult>,
    ) -> watch::Receiver<bool> {
        let (sender, receiver) = watch::channel(false);
        let shared = self.clone();
        tokio::spawn(async move {
            if let Some(before) = before {
                if let Err(error) =
                    crate::llm::native::process::cut_in_time(wait_done(before)).await
                {
                    shared.fail(native_error(
                        NativeClientId::Antigravity,
                        NativeFailure::Failed,
                        error,
                    ));
                    let _ = sender.send(true);
                    return;
                }
                if !results.is_empty() {
                    shared.answer(results.clone());
                }
            } else if !results.is_empty() {
                shared.answer(results);
            }
            shared.ask(prompt).await;
            let _ = sender.send(true);
        });
        receiver
    }

    pub(super) async fn ask(self: &Arc<Self>, prompt: Vec<Value>) {
        let (asked, session_id) = {
            let mut state = self.lock();
            state.asked += 1;
            state.muted = false;
            state.notice.clear();
            state.seen = Tokens::default();
            state.reported = Tokens::default();
            (state.asked, state.session_id.clone())
        };
        let program = self.lock().program.clone();
        let Some(program) = program else { return };
        match program
            .rpc
            .call(
                "session/prompt",
                json!({ "sessionId": session_id, "prompt": prompt }),
            )
            .await
        {
            Ok(result) => {
                let same = self.lock().asked == asked;
                if same {
                    let reason = match result.get("stopReason").and_then(Value::as_str) {
                        Some("max_tokens") => FinishReason::Length,
                        Some("refusal") => FinishReason::ContentFilter,
                        _ => FinishReason::Stop,
                    };
                    self.finish(reason);
                }
            }
            Err(error) => self.fail(error),
        }
    }

    pub(super) fn interrupt(&self) -> bool {
        let (program, session_id) = {
            let mut state = self.lock();
            if state.closed || state.stopped || state.session_id.is_empty() {
                return false;
            }
            state.asked += 1;
            state.muted = true;
            (state.program.clone(), state.session_id.clone())
        };
        self.events.drop_events();
        if let Some(program) = program {
            program
                .rpc
                .send(json!({ "method": "session/cancel", "params": { "sessionId": session_id } }));
        }
        true
    }

    pub(super) async fn restricted(&self) -> Result<(), StreamError> {
        let commands = self.lock().commands.clone();
        let commands =
            match tokio::time::timeout(std::time::Duration::from_millis(READY_MS), commands.wait())
                .await
            {
                Ok(commands) => commands,
                Err(_) => vec![UNRESTRICTED.to_owned()],
            };
        if commands.iter().any(|name| name == UNRESTRICTED) {
            return Err(native_error(
                NativeClientId::Antigravity,
                NativeFailure::Missing,
                "This version of Antigravity cannot be limited to Kou's tools.",
            ));
        }
        Ok(())
    }

    /// False when this version does not tell back exactly the same conversation.
    pub(super) async fn recall(
        self: &Arc<Self>,
        program: &AntigravityProgram,
        session_id: &str,
        past: &[Turn],
    ) -> bool {
        let earlier = earlier_conversation(past, &|name| format!("{OWN_TOOL}{name}"));
        self.lock().replay = Some(Replay {
            said: String::new(),
            calls: Vec::new(),
        });
        self.new_commands();
        let result = program.recall(session_id, &earlier.steps).await;
        let replay = self.lock().replay.take();
        let Ok(()) = result else {
            return false;
        };
        let Some(replay) = replay else {
            return false;
        };
        let plain = |text: &str| -> String {
            text.chars()
                .filter(|character| !character.is_whitespace())
                .collect()
        };
        plain(&replay.said) == plain(&earlier.said)
            && replay.calls.join(",") == earlier.calls.join(",")
    }

    pub(super) fn resume(
        self: &Arc<Self>,
        messages: Vec<crate::llm::messages::ChatMessage>,
        results: Vec<NativeToolResult>,
    ) -> bool {
        let (before, muted) = {
            let mut state = self.lock();
            if state.closed || state.stopped {
                return false;
            }
            (state.asking.take(), state.muted)
        };
        let (_, now) = conversation_of(&messages);
        let prompt = prompt_of(now, &[]);
        let receiver = if muted {
            self.spawn_prompt(prompt, before, results)
        } else {
            let receiver = self.spawn_prompt(prompt, None, Vec::new());
            if let Some(before) = before
                && !results.is_empty()
            {
                let shared = self.clone();
                tokio::spawn(async move {
                    wait_done(before).await;
                    shared.answer(results);
                });
            }
            receiver
        };
        self.lock().asking = Some(receiver);
        true
    }
}

pub(super) async fn wait_done(mut receiver: watch::Receiver<bool>) {
    loop {
        if *receiver.borrow() {
            return;
        }
        if receiver.changed().await.is_err() {
            return;
        }
    }
}
