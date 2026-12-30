//! What a routine run saves of itself while it works, so a retry or a restart continues it.
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use serde_json::Value;

use crate::gateway::call::channel::VoiceChannel;
use crate::llm::loop_runner::RunJournal;
use crate::llm::message_media::rehydrate_media;
use crate::llm::messages::{ChatMessage, ToolCall};
use crate::llm::resume::{SavedCall, resume_messages};
use crate::llm::stored::{stored_messages, stored_value};
use crate::llm::tool_output::ToolResultOutput;
use crate::routine::{
    RoutineExecuteOptions, RoutineReport, RoutineSession, SharedReport, finish_routine_call,
    save_routine_call, save_routine_session,
};
use crate::tools::send_message::SendRef;
use crate::tools::turn_closed;

const REPORTED_TOOLS_MAX: usize = 12;

fn locked<T>(value: &Mutex<T>) -> MutexGuard<'_, T> {
    value.lock().unwrap_or_else(PoisonError::into_inner)
}

pub(super) struct RunLog {
    data_dir: PathBuf,
    options: RoutineExecuteOptions,
    send_ref: SendRef,
    voice: Arc<VoiceChannel>,
    user_message: String,
    /// The saved run has not seen this run's message yet.
    queued: AtomicBool,
    closing: AtomicBool,
    called: Mutex<Vec<String>>,
}

impl RunLog {
    pub(super) fn new(
        data_dir: PathBuf,
        options: RoutineExecuteOptions,
        send_ref: SendRef,
        voice: Arc<VoiceChannel>,
        user_message: &str,
    ) -> Self {
        let queued = options.session.as_ref().is_some_and(|session| {
            let session = locked(session);
            session.messages.is_some() && session.user_message.as_deref() != Some(user_message)
        });
        RunLog {
            data_dir,
            options,
            send_ref,
            voice,
            user_message: user_message.to_owned(),
            queued: AtomicBool::new(queued),
            closing: AtomicBool::new(false),
            called: Mutex::default(),
        }
    }

    fn saved_messages(&self) -> Vec<ChatMessage> {
        let session = self.options.session.as_deref().map(locked);
        let Some(saved) = session
            .as_ref()
            .and_then(|session| session.messages.as_ref())
        else {
            return vec![ChatMessage::user(self.user_message.clone())];
        };
        let base: Vec<ChatMessage> = saved
            .iter()
            .filter_map(|message| stored_messages(&rehydrate_media(message)))
            .flatten()
            .collect();
        let calls: Vec<SavedCall> = session
            .iter()
            .flat_map(|session| session.calls.iter().flatten())
            .map(|call| SavedCall {
                id: call.id.clone(),
                name: call.name.clone(),
                input: call.input.clone(),
                result: call.result.clone(),
                error: call.error.clone(),
            })
            .collect();
        resume_messages(&base, &calls)
    }

    /// The conversation for the next attempt.
    pub(super) fn messages(&self) -> Vec<ChatMessage> {
        locked(&self.called).clear();
        let mut messages = self.saved_messages();
        if self.queued.load(Ordering::SeqCst) {
            messages.push(ChatMessage::user(self.user_message.clone()));
        }
        messages
    }

    /// Leaves the names of the tools used when the run gave no summary.
    pub(super) fn report_tools(&self) {
        let Some(report) = &self.options.report else {
            return;
        };
        let called = locked(&self.called);
        let mut report = locked(report);
        if !called.is_empty() && report.summary.as_deref().is_none_or(str::is_empty) {
            report.tools = Some(called.clone());
        }
    }

    /// The conversation that asks for the missing outcome; `None` when it is already recorded.
    pub(super) fn closing_messages(
        &self,
        final_text: &str,
        hint: &str,
    ) -> Option<Vec<ChatMessage>> {
        let session = self.options.session.as_ref()?;
        if self.outcome_recorded() || self.voice.connected() {
            return None;
        }
        self.closing.store(true, Ordering::SeqCst);
        let answered = locked(session).calls.as_ref().is_none_or(Vec::is_empty);
        let mut messages = self.saved_messages();
        if answered && !final_text.trim().is_empty() {
            messages.push(ChatMessage::Assistant {
                content: Some(final_text.to_owned()),
                tool_calls: None,
                reasoning_content: None,
            });
        }
        messages.push(ChatMessage::user(hint));
        Some(messages)
    }

    fn outcome_recorded(&self) -> bool {
        self.options
            .report
            .as_ref()
            .is_none_or(|report| locked(report).status.is_some())
    }

    fn update(&self, change: impl FnOnce(&mut RoutineSession, Option<RoutineReport>)) {
        if let Some(session) = &self.options.session {
            let report = self.options.report.as_ref().map(current_report);
            change(&mut locked(session), report);
        }
    }

    fn warn(&self, result: Result<(), crate::routine::RoutineError>) {
        if let Err(error) = result {
            crate::log_warn!("[routine] could not save the run in progress: {error}");
        }
    }
}

fn current_report(report: &SharedReport) -> RoutineReport {
    locked(report).clone()
}

impl RunJournal for RunLog {
    fn request(&self, messages: &[ChatMessage]) {
        self.queued.store(false, Ordering::SeqCst);
        self.update(|session, report| {
            session.messages = Some(
                messages
                    .iter()
                    .filter(|message| !matches!(message, ChatMessage::System { .. }))
                    .map(stored_value)
                    .collect(),
            );
            session.calls = Some(Vec::new());
            session.report = report;
            self.warn(save_routine_session(&self.data_dir, session));
        });
    }

    fn tool_started(&self, call: &ToolCall) {
        let name = &call.function.name;
        {
            let mut called = locked(&self.called);
            if called.len() < REPORTED_TOOLS_MAX && !called.contains(name) {
                called.push(name.clone());
            }
        }
        let input = serde_json::from_str(&call.function.arguments)
            .unwrap_or_else(|_| Value::String(call.function.arguments.clone()));
        self.update(|session, report| {
            session.report = report;
            self.warn(save_routine_call(
                &self.data_dir,
                session,
                &call.id,
                name,
                input,
            ));
        });
    }

    fn tool_finished(&self, call: &ToolCall, result: &ChatMessage) {
        let (output, error) = match result {
            ChatMessage::ToolResult {
                output: ToolResultOutput::ErrorText { value },
                ..
            } => (None, Some(value.clone())),
            ChatMessage::ToolResult {
                output: ToolResultOutput::Json { value },
                ..
            } => (Some(value.clone()), None),
            ChatMessage::ToolResult { content, .. } | ChatMessage::Tool { content, .. } => {
                (Some(Value::String(content.clone())), None)
            }
            _ => (None, None),
        };
        let kind = if error.is_some() {
            "tool-error"
        } else {
            "tool-result"
        };
        self.update(|session, report| {
            session.report = report;
            self.warn(finish_routine_call(
                &self.data_dir,
                session,
                &call.id,
                kind,
                output,
                error,
            ));
        });
    }

    fn finished(&self) -> bool {
        if self.closing.load(Ordering::SeqCst) {
            self.outcome_recorded()
        } else {
            turn_closed(Some(&self.send_ref)) || self.voice.ending()
        }
    }
}
