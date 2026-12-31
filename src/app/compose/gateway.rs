//! Late-bound gateway integration for the composed runtime: approvals, questions, push
//! notifications and the approval designer are attached after `GatewayState` exists.
use std::sync::{Arc, Mutex, Weak};

use kou_protocol::{NoticeCode, NoticeEvent, PushEvent, TextParams};
use serde_json::{Map, Value};

use crate::app::routine::{PushFns, RoutineNotifyDeps, create_routine_notify};
use crate::gateway::devices::now_ms;
use crate::gateway::event_store::EventStore;
use crate::gateway::push::approvals::ApprovalDesigner;
use crate::gateway::push::notify::{DEFAULT_RELAY, NotifyService};
use crate::gateway::router::GatewayState;
use crate::gateway::turn::{TurnRequest, TurnRunner};
use crate::routine::{
    ChannelDelivery, RoutineNotifyFn, RoutineReportErrorFn, RoutineView, ViewFormat,
};
use crate::subagents::ActiveChangeHandler;
use crate::subagents::delivery::{NoticeMessage, NoticeScheduler};
use crate::tools::PreApprover;
use crate::tools::browser::BrowserHandoffHub;
use crate::tools::registry::Approver;

#[derive(Clone, Default)]
pub struct GatewayBinding {
    state: Arc<Mutex<Option<Weak<GatewayState>>>>,
    events: Arc<Mutex<Option<Arc<EventStore>>>>,
    notify: Arc<Mutex<Option<Arc<NotifyService>>>>,
    browser_handoff: Arc<Mutex<Option<Arc<BrowserHandoffHub>>>>,
}

impl GatewayBinding {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_browser_handoff(&self, hub: Arc<BrowserHandoffHub>) {
        if let Ok(mut slot) = self.browser_handoff.lock() {
            *slot = Some(hub);
        }
    }

    /// Attaches the gateway state: stores lookups, push service and optional designer.
    pub fn bind(&self, state: &Arc<GatewayState>, designer: Option<Arc<dyn ApprovalDesigner>>) {
        if let Ok(mut slot) = self.state.lock() {
            *slot = Some(Arc::downgrade(state));
        }
        if let Ok(mut slot) = self.events.lock() {
            *slot = state.events.clone();
        }
        if let Some(data_dir) = &state.data_dir {
            let relay = std::env::var("KOU_RELAY_URL").unwrap_or_else(|_| DEFAULT_RELAY.to_owned());
            let service = Arc::new(NotifyService::new(data_dir, state.devices.clone(), relay));
            state.push_runtime().set_notify(service.clone());
            if let Ok(mut slot) = self.notify.lock() {
                *slot = Some(service);
            }
        }
        if let Some(designer) = designer {
            state.push_runtime().set_designer(designer);
        }
        if let Some(hub) = self
            .browser_handoff
            .lock()
            .ok()
            .and_then(|slot| slot.clone())
        {
            crate::gateway::browser::install_browser_handoff(state, (*hub).clone());
        }
    }

    /// Emits one `subagents` feed event per parent session whose active list changed.
    pub fn subagent_active_handler(&self) -> ActiveChangeHandler {
        super::subagent_events::handler(self.clone())
    }

    pub fn state(&self) -> Option<Arc<GatewayState>> {
        self.state
            .lock()
            .ok()
            .and_then(|slot| slot.as_ref().and_then(Weak::upgrade))
    }

    pub fn events(&self) -> Option<Arc<EventStore>> {
        self.events.lock().ok().and_then(|slot| slot.clone())
    }

    pub fn notify_service(&self) -> Option<Arc<NotifyService>> {
        self.notify.lock().ok().and_then(|slot| slot.clone())
    }

    pub fn approver(&self) -> Arc<dyn Approver> {
        Arc::new(super::gateway_approvers::GatewayPreApprover {
            binding: self.clone(),
        })
    }

    /// Starts a ringing in-app call through the bound gateway state.
    pub fn start_call(&self) -> Arc<dyn crate::tools::call::StartCall> {
        super::call_start::start_call(self.clone())
    }

    /// Tool-gate approver used by tools that own their policy check (vault fill, widgets).
    pub fn pre_approver(&self) -> Arc<dyn PreApprover> {
        Arc::new(super::gateway_approvers::GatewayPreApprover {
            binding: self.clone(),
        })
    }

    /// Wakes the parent chat so it reads a finished subagent result.
    pub fn subagent_scheduler(&self) -> NoticeScheduler {
        let binding = self.clone();
        Arc::new(move |notice| {
            let binding = binding.clone();
            Box::pin(async move { binding.deliver_subagent_notice(notice).await })
        })
    }

    async fn deliver_subagent_notice(&self, notice: NoticeMessage) -> Result<(), String> {
        self.schedule_turn(notice.session_id, notice.text, notice.name)
            .await
    }

    /// Runs harness work as a turn of that chat and waits until it ends.
    pub async fn schedule_turn(
        &self,
        session_id: String,
        text: String,
        name: String,
    ) -> Result<(), String> {
        let runner = self
            .state()
            .and_then(|state| state.turn_runner.clone())
            .ok_or_else(|| "the chat runtime is not available".to_owned())?;
        self.schedule_with(runner, session_id, text, name).await
    }

    /// Same queue as the turns of that chat, for work that must not overlap them.
    pub async fn schedule_with(
        &self,
        runner: Arc<dyn TurnRunner>,
        session_id: String,
        text: String,
        name: String,
    ) -> Result<(), String> {
        let state = self
            .state()
            .ok_or_else(|| "the gateway is not available".to_owned())?;
        let (Some(events), Some(sessions)) = (state.events.clone(), state.sessions.clone()) else {
            return Err("the chat runtime is not available".to_owned());
        };
        let turn = TurnRequest {
            session_id,
            text,
            user_message_id: 0,
            reply_to: None,
            todo: None,
            retry: false,
            name: Some(name),
            resume: None,
            voice: None,
            events,
            sessions,
        };
        let turns = state.push_runtime().turns().clone();
        turns.schedule(state, runner, turn).await
    }

    pub fn questioner(&self) -> Arc<dyn crate::app::turn::QuestionAsker> {
        Arc::new(super::gateway_approvers::GatewayQuestioner {
            binding: self.clone(),
        })
    }

    /// Routine notice sink: views and text go through the push channel, then record the notice.
    pub fn routine_notify(&self) -> RoutineNotifyFn {
        let record = self.clone();
        let send = self.clone();
        let show = self.clone();
        create_routine_notify(RoutineNotifyDeps {
            push: Some(PushFns {
                send: Arc::new(move |text, session| {
                    let send = send.clone();
                    Box::pin(async move {
                        send.deliver_notice(text, session)
                            .await
                            .map(|()| ChannelDelivery::Delivered)
                    })
                }),
                show_view: Some(Arc::new(move |view, session| {
                    let show = show.clone();
                    Box::pin(async move { show.show_view(view, session) })
                })),
            }),
            record_notice: Arc::new(move |text, session| {
                let record = record.clone();
                Box::pin(async move { record.record_notice(text, session).await })
            }),
        })
    }

    /// A routine result that never arrived is shown like a failed turn, in the default chat.
    pub fn routine_error(&self) -> RoutineReportErrorFn {
        let binding = self.clone();
        Arc::new(move |error| {
            let Some(state) = binding.state() else {
                return;
            };
            let Some(events) = binding.events().or_else(|| state.events.clone()) else {
                return;
            };
            let session = crate::gateway::push::messages::default_session(&state);
            let _ = events.append_new(PushEvent::Error(kou_protocol::ErrorEvent {
                id: 0,
                at: now_ms(),
                session_id: Some(session),
                code: error.code,
                message: error.message,
                retryable: error.retryable,
                profile_failure: None,
                actions: error.actions,
                user_message_id: None,
            }));
        })
    }

    pub fn show_turn_view(
        &self,
        turn: &crate::gateway::turn::TurnRequest,
        title: String,
        code: String,
        format: kou_protocol::ViewFormat,
    ) -> Result<i64, String> {
        if let Some(state) = self.state() {
            return crate::gateway::push::messages::show_view_event(
                &state,
                &turn.events,
                self.notify_service(),
                Some(&turn.session_id),
                title,
                code,
                format,
            )
            .map_err(|error| error.to_string());
        }
        crate::app::turn::events::view(turn, title, code, format).map_err(|error| error.to_string())
    }

    fn show_view(&self, view: RoutineView, session_id: Option<String>) -> Result<(), String> {
        let state = self
            .state()
            .ok_or_else(|| "the gateway is not available".to_owned())?;
        let events = self
            .events()
            .or_else(|| state.events.clone())
            .ok_or_else(|| "events unavailable".to_owned())?;
        let format = match view.format {
            ViewFormat::Html => kou_protocol::ViewFormat::Html,
            ViewFormat::Svg => kou_protocol::ViewFormat::Svg,
        };
        crate::gateway::push::messages::show_view_event(
            &state,
            &events,
            self.notify_service(),
            session_id.as_deref(),
            view.title,
            view.code,
            format,
        )
        .map(|_| ())
        .map_err(|error| error.to_string())
    }

    async fn record_notice(&self, text: String, session_id: Option<String>) -> Result<(), String> {
        let state = self.state();
        let session = session_id
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty())
            .or_else(|| {
                state
                    .as_ref()
                    .map(|state| crate::gateway::push::messages::default_session(state))
            })
            .unwrap_or_default();
        if session.is_empty() {
            return Ok(());
        }
        let Some(sessions) = state.and_then(|state| state.sessions.clone()) else {
            return Ok(());
        };
        sessions
            .record_notice(&session, &text)
            .map_err(|error| error.to_string())
    }

    async fn deliver_notice(&self, text: String, session_id: Option<String>) -> Result<(), String> {
        let state = self.state();
        let session = session_id
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty())
            .or_else(|| {
                state
                    .as_ref()
                    .map(|state| crate::gateway::push::messages::default_session(state))
            })
            .unwrap_or_default();
        let event_id = if let Some(events) = self.events() {
            events
                .append_new(PushEvent::Notice(NoticeEvent {
                    id: 0,
                    at: now_ms(),
                    session_id: (!session.is_empty()).then(|| session.clone()),
                    text: text.clone(),
                    code: None,
                    params: None,
                }))
                .map_err(|error| error.to_string())?
        } else {
            0
        };
        if let Some(service) = self.notify_service()
            && !service.devices_snapshot().is_empty()
        {
            let mut extra = Map::new();
            if !session.is_empty() {
                extra.insert("sessionId".to_owned(), Value::String(session.clone()));
            }
            let session_name = state
                .as_ref()
                .and_then(|state| crate::gateway::push::messages::session_name(state, &session));
            tokio::spawn(async move {
                service
                    .notify(&text, event_id, "notice", &extra, session_name.as_deref())
                    .await;
            });
        }
        Ok(())
    }

    /// Records a coded system notice and wakes registered devices. Returns whether it was stored.
    pub fn push_notice(
        &self,
        session_id: &str,
        text: &str,
        code: NoticeCode,
        params: Option<TextParams>,
    ) -> bool {
        let session = session_id.trim().to_owned();
        let state = self.state();
        let Some(events) = self
            .events()
            .or_else(|| state.as_ref().and_then(|s| s.events.clone()))
        else {
            return false;
        };
        let event_id = match events.append_new(PushEvent::Notice(NoticeEvent {
            id: 0,
            at: now_ms(),
            session_id: (!session.is_empty()).then(|| session.clone()),
            text: text.to_owned(),
            code: Some(code),
            params,
        })) {
            Ok(id) => id,
            Err(_) => return false,
        };
        if let Some(service) = self.notify_service()
            && !service.devices_snapshot().is_empty()
        {
            let mut extra = Map::new();
            if !session.is_empty() {
                extra.insert("sessionId".to_owned(), Value::String(session.clone()));
            }
            let session_name = state
                .as_ref()
                .and_then(|state| crate::gateway::push::messages::session_name(state, &session));
            let text = text.to_owned();
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(async move {
                    service
                        .notify(&text, event_id, "notice", &extra, session_name.as_deref())
                        .await;
                });
            }
        }
        true
    }
}
