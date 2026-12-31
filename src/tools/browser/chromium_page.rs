use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chromiumoxide::cdp::browser_protocol::dom::EnableParams as DomEnableParams;
use chromiumoxide::cdp::browser_protocol::emulation::{
    SetDeviceMetricsOverrideParams, SetUserAgentOverrideParams,
    UserAgentMetadata as CdpUserAgentMetadata,
};
use chromiumoxide::cdp::browser_protocol::network::{
    EventLoadingFailed, EventLoadingFinished, EventRequestWillBeSent,
};
use chromiumoxide::cdp::browser_protocol::page::{
    AddScriptToEvaluateOnNewDocumentParams, EnableParams as PageEnableParams,
    EventJavascriptDialogOpening, HandleJavaScriptDialogParams,
};
use chromiumoxide::page::Page;
use futures_util::StreamExt;
use serde_json::Value;

use super::backend::{
    ActTarget, BoxFuture, CdpControl, DialogSeen, DialogSpec, DriverResult, NavResult, PageDriver,
    ScreenshotRequest,
};
use super::launch::{BrowserKind, browser_user_agent, browser_user_agent_metadata};
use super::types::DEFAULT_TIMEOUT_MS;

pub(crate) struct DialogSlot {
    pub(crate) spec: Option<DialogSpec>,
    pub(crate) seen: Option<DialogSeen>,
}

#[derive(Default)]
pub(crate) struct NetworkActivity {
    inflight: Mutex<HashSet<String>>,
    last: Mutex<Option<Instant>>,
}

impl NetworkActivity {
    fn touch(&self) {
        let mut last = self
            .last
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *last = Some(Instant::now());
    }

    fn started(&self, id: String) {
        self.inflight
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(id);
        self.touch();
    }

    fn finished(&self, id: &str) {
        self.inflight
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(id);
        self.touch();
    }

    pub(crate) fn idle_for(&self, quiet: Duration) -> bool {
        let busy = !self
            .inflight
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .is_empty();
        if busy {
            return false;
        }
        let last = *self
            .last
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        last.is_none_or(|last| last.elapsed() >= quiet)
    }
}

async fn spawn_network_listeners(page: &Page, activity: Arc<NetworkActivity>) {
    let started = page.event_listener::<EventRequestWillBeSent>().await;
    let finished = page.event_listener::<EventLoadingFinished>().await;
    let failed = page.event_listener::<EventLoadingFailed>().await;
    if let Ok(mut events) = started {
        let activity = activity.clone();
        tokio::spawn(async move {
            while let Some(event) = events.next().await {
                let id: String = event.request_id.as_ref().to_owned();
                activity.started(id);
            }
        });
    }
    if let Ok(mut events) = finished {
        let activity = activity.clone();
        tokio::spawn(async move {
            while let Some(event) = events.next().await {
                let id: String = event.request_id.as_ref().to_owned();
                activity.finished(&id);
            }
        });
    }
    if let Ok(mut events) = failed {
        tokio::spawn(async move {
            while let Some(event) = events.next().await {
                let id: String = event.request_id.as_ref().to_owned();
                activity.finished(&id);
            }
        });
    }
}

pub struct ChromiumPage {
    pub(crate) page: Page,
    closed: AtomicBool,
    default_timeout_ms: AtomicU64,
    pub(crate) dialog: Arc<Mutex<DialogSlot>>,
    pub(crate) network: Arc<NetworkActivity>,
}

async fn setup_page(page: &Page, kind: Option<BrowserKind>, version: Option<&str>) {
    let _ = page.execute(PageEnableParams::default()).await;
    let _ = page
        .execute(AddScriptToEvaluateOnNewDocumentParams::new(
            "globalThis.__name = (fn) => fn;",
        ))
        .await;
    let _ = page.execute(DomEnableParams::default()).await;
    let (Some(kind), Some(version)) = (kind, version) else {
        return;
    };
    if let Ok(metrics) = SetDeviceMetricsOverrideParams::builder()
        .width(0)
        .height(0)
        .device_scale_factor(0.0)
        .mobile(false)
        .screen_width(1920)
        .screen_height(1080)
        .build()
    {
        let _ = page.execute(metrics).await;
    }
    let meta = browser_user_agent_metadata();
    if let Ok(cdp_meta) = CdpUserAgentMetadata::builder()
        .platform(meta.platform)
        .platform_version(meta.platform_version)
        .architecture(meta.architecture)
        .model(meta.model)
        .mobile(meta.mobile)
        .bitness(meta.bitness)
        .wow64(meta.wow64)
        .build()
        && let Ok(params) = SetUserAgentOverrideParams::builder()
            .user_agent(browser_user_agent(kind, version))
            .user_agent_metadata(cdp_meta)
            .build()
    {
        let _ = page.execute(params).await;
    }
}

fn spawn_dialog_listener(
    page: Page,
    slot: Arc<Mutex<DialogSlot>>,
    mut events: chromiumoxide::listeners::EventStream<EventJavascriptDialogOpening>,
) {
    tokio::spawn(async move {
        while let Some(event) = events.next().await {
            let dialog_type = event.r#type.as_ref().to_owned();
            let message = event.message.clone();
            let (accepted, prompt_text) = {
                let mut guard = slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                let spec = guard.spec.take();
                let accepted = spec.as_ref().map(|spec| spec.accept).unwrap_or(false);
                let prompt_text = if accepted {
                    spec.and_then(|spec| spec.text)
                } else {
                    None
                };
                guard.seen = Some(DialogSeen {
                    dialog_type,
                    message,
                    accepted,
                });
                (accepted, prompt_text)
            };
            let params = HandleJavaScriptDialogParams {
                accept: accepted,
                prompt_text,
            };
            let _ = page.execute(params).await;
        }
    });
}

impl ChromiumPage {
    pub(crate) async fn create(
        page: Page,
        kind: Option<BrowserKind>,
        version: Option<String>,
    ) -> DriverResult<Arc<Self>> {
        setup_page(&page, kind, version.as_deref()).await;
        let dialog = Arc::new(Mutex::new(DialogSlot {
            spec: None,
            seen: None,
        }));
        if let Ok(events) = page.event_listener::<EventJavascriptDialogOpening>().await {
            spawn_dialog_listener(page.clone(), dialog.clone(), events);
        }
        let network = Arc::new(NetworkActivity::default());
        spawn_network_listeners(&page, network.clone()).await;
        Ok(Arc::new(ChromiumPage {
            page,
            closed: AtomicBool::new(false),
            default_timeout_ms: AtomicU64::new(DEFAULT_TIMEOUT_MS),
            dialog,
            network,
        }))
    }

    pub(crate) fn existing(
        page: Page,
        _kind: Option<BrowserKind>,
        _version: Option<String>,
    ) -> Self {
        ChromiumPage {
            page,
            closed: AtomicBool::new(false),
            default_timeout_ms: AtomicU64::new(DEFAULT_TIMEOUT_MS),
            dialog: Arc::new(Mutex::new(DialogSlot {
                spec: None,
                seen: None,
            })),
            network: Arc::new(NetworkActivity::default()),
        }
    }

    pub(crate) fn timeout_ms(&self) -> u64 {
        self.default_timeout_ms.load(Ordering::SeqCst)
    }
}

impl PageDriver for ChromiumPage {
    fn url(&self) -> BoxFuture<'_, String> {
        Box::pin(async move { self.page.url().await.ok().flatten().unwrap_or_default() })
    }

    fn title(&self) -> BoxFuture<'_, String> {
        Box::pin(async move {
            match self.eval_value(0, "document.title").await {
                Ok(Value::String(title)) => title,
                _ => String::new(),
            }
        })
    }

    fn goto<'a>(&'a self, url: &'a str, timeout_ms: u64) -> BoxFuture<'a, DriverResult<NavResult>> {
        Box::pin(async move { self.goto_impl(url, timeout_ms).await })
    }

    fn close(&self) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            self.closed.store(true, Ordering::SeqCst);
            let page = self.page.clone();
            let _ = page.close().await;
        })
    }

    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    fn set_default_timeout(&self, timeout_ms: u64) {
        self.default_timeout_ms.store(timeout_ms, Ordering::SeqCst);
    }

    fn wait_for_load_state<'a>(&'a self, state: &'a str, timeout_ms: u64) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            self.wait_load_state_impl(state, timeout_ms).await;
        })
    }

    fn frame_urls(&self) -> BoxFuture<'_, Vec<String>> {
        Box::pin(async move {
            let frames = self.ordered_frames().await;
            let mut urls = Vec::with_capacity(frames.len());
            for frame in frames {
                let url = self
                    .page
                    .frame_url(frame)
                    .await
                    .ok()
                    .flatten()
                    .unwrap_or_default();
                urls.push(url);
            }
            urls
        })
    }

    fn evaluate_owned(
        &self,
        frame: usize,
        expression: String,
    ) -> BoxFuture<'_, DriverResult<Value>> {
        Box::pin(async move { self.eval_value(frame, &expression).await })
    }

    fn go_back(&self) -> BoxFuture<'_, DriverResult<()>> {
        Box::pin(async move { self.go_back_impl().await })
    }

    fn click<'a>(
        &'a self,
        target: &'a ActTarget,
        dialog: Option<DialogSpec>,
    ) -> BoxFuture<'a, DriverResult<Option<DialogSeen>>> {
        Box::pin(async move { self.click_impl(target, dialog).await })
    }

    fn fill<'a>(
        &'a self,
        target: &'a ActTarget,
        value: &'a str,
    ) -> BoxFuture<'a, DriverResult<String>> {
        Box::pin(async move { self.fill_impl(target, value).await })
    }

    fn select<'a>(
        &'a self,
        target: &'a ActTarget,
        value: &'a str,
    ) -> BoxFuture<'a, DriverResult<()>> {
        Box::pin(async move { self.select_impl(target, value).await })
    }

    fn upload<'a>(
        &'a self,
        target: &'a ActTarget,
        path: &'a str,
    ) -> BoxFuture<'a, DriverResult<()>> {
        Box::pin(async move { self.upload_impl(target, path).await })
    }

    fn hover<'a>(&'a self, target: &'a ActTarget) -> BoxFuture<'a, DriverResult<()>> {
        Box::pin(async move { self.hover_impl(target).await })
    }

    fn scroll<'a>(
        &'a self,
        target: Option<&'a ActTarget>,
        amount: i64,
    ) -> BoxFuture<'a, DriverResult<Option<String>>> {
        Box::pin(async move { self.scroll_impl(target, amount).await })
    }

    fn wheel(&self, x: f64, y: f64, delta_y: i64) -> BoxFuture<'_, DriverResult<()>> {
        Box::pin(async move { self.wheel_impl(x, y, delta_y).await })
    }

    fn press<'a>(&'a self, key: &'a str) -> BoxFuture<'a, DriverResult<()>> {
        Box::pin(async move { self.press_impl(key).await })
    }

    fn screenshot<'a>(
        &'a self,
        request: &'a ScreenshotRequest,
    ) -> BoxFuture<'a, DriverResult<Vec<u8>>> {
        Box::pin(async move { self.screenshot_impl(request).await })
    }

    fn live_control(&self) -> BoxFuture<'_, DriverResult<Arc<dyn CdpControl>>> {
        Box::pin(async move { self.live_control_impl().await })
    }
}
