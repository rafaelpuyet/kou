//! Routine tool filters, day windows and channel notice delivery.
use std::collections::BTreeMap;
use std::sync::Arc;

use chrono::{DateTime, Local, TimeZone};
use futures_util::future::BoxFuture;

use crate::routine::{
    ChannelDelivery, RoutineDeliveryTarget, RoutineNotification, RoutineNotifyFn, RoutineView,
};

pub const ROUTINE_EXCLUDED_TOOL_NAMES: &[&str] = &["clarify", "send_message"];

pub fn without_routine_tools<T: Clone>(tools: &BTreeMap<String, T>) -> BTreeMap<String, T> {
    tools
        .iter()
        .filter(|(name, _)| !ROUTINE_EXCLUDED_TOOL_NAMES.contains(&name.as_str()))
        .map(|(name, tool)| (name.clone(), tool.clone()))
        .collect()
}

/// Yesterday's local midnight to today's local midnight.
pub fn previous_day(now: DateTime<Local>) -> (DateTime<Local>, DateTime<Local>) {
    let shift = crate::util::timezone::shift_for(now);
    let shifted = now + shift;
    let midnight = |offset: i64| {
        let date = shifted.date_naive() + chrono::Duration::days(offset);
        let naive = date.and_hms_opt(0, 0, 0).expect("midnight");
        let value = match Local.from_local_datetime(&naive) {
            chrono::LocalResult::Single(value) => value,
            chrono::LocalResult::Ambiguous(first, _) => first,
            chrono::LocalResult::None => Local.from_utc_datetime(&naive),
        };
        value - shift
    };
    (midnight(-1), midnight(0))
}

pub type PushSendFn = Arc<
    dyn Fn(String, Option<String>) -> BoxFuture<'static, Result<ChannelDelivery, String>>
        + Send
        + Sync,
>;
pub type PushShowViewFn = Arc<
    dyn Fn(RoutineView, Option<String>) -> BoxFuture<'static, Result<(), String>> + Send + Sync,
>;
pub type RecordNoticeFn =
    Arc<dyn Fn(String, Option<String>) -> BoxFuture<'static, Result<(), String>> + Send + Sync>;

pub struct PushFns {
    pub send: PushSendFn,
    pub show_view: Option<PushShowViewFn>,
}

pub struct RoutineNotifyDeps {
    pub push: Option<PushFns>,
    pub record_notice: RecordNoticeFn,
}

/// Builds the mayor delivery callback: push view/message when available, then record the notice.
pub fn create_routine_notify(deps: RoutineNotifyDeps) -> RoutineNotifyFn {
    Arc::new(move |text, target| {
        let record = deps.record_notice.clone();
        let target = target.clone();
        let push = deps.push.as_ref().map(|push| {
            let send = push.send.clone();
            let show_view = push.show_view.clone();
            (send, show_view)
        });
        Box::pin(async move {
            let session_id = Some(target.session_id.clone()).filter(|value| !value.is_empty());
            let view = target.view.clone();
            let content = view
                .as_ref()
                .map(|view| view.title.clone())
                .unwrap_or_else(|| text.clone());
            if let Some((send, show_view)) = push {
                if let (Some(view), Some(show_view)) = (view.clone(), show_view) {
                    show_view(view, session_id.clone())
                        .await
                        .map_err(|error| error.to_string())?;
                } else {
                    let status = send(content.clone(), session_id.clone())
                        .await
                        .map_err(|error| error.to_string())?;
                    if matches!(status, ChannelDelivery::Queued | ChannelDelivery::Failed) {
                        return Ok(Some(RoutineNotification {
                            status,
                            error: None,
                        }));
                    }
                }
                match record(content, session_id).await {
                    Ok(()) => Ok(Some(RoutineNotification {
                        status: ChannelDelivery::Delivered,
                        error: None,
                    })),
                    Err(error) => Ok(Some(RoutineNotification {
                        status: ChannelDelivery::Delivered,
                        error: Some(error),
                    })),
                }
            } else {
                record(content, session_id)
                    .await
                    .map_err(|error| error.to_string())?;
                Ok(Some(RoutineNotification {
                    status: ChannelDelivery::Delivered,
                    error: None,
                }))
            }
        })
    })
}

/// Default target for a routine notice: the bound chat, or the default session id string.
pub fn delivery_target(session_id: &str, view: Option<RoutineView>) -> RoutineDeliveryTarget {
    RoutineDeliveryTarget {
        session_id: session_id.to_owned(),
        view,
    }
}
