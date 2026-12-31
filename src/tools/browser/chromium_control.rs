use std::str::FromStr;

use chromiumoxide::cdp::browser_protocol::input::{
    DispatchKeyEventParams, DispatchKeyEventType, DispatchMouseEventParams, DispatchMouseEventType,
    InsertTextParams, MouseButton,
};
use chromiumoxide::cdp::browser_protocol::page::{
    EventScreencastFrame, ScreencastFrameAckParams, StartScreencastFormat, StartScreencastParams,
    StopScreencastParams,
};
use chromiumoxide::page::Page;
use futures_util::StreamExt;
use serde_json::Value;

use super::backend::{BoxFuture, CdpControl, DriverResult, FrameCallback};

pub struct ChromiumControl {
    page: Page,
    task: tokio::sync::Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl ChromiumControl {
    pub(crate) fn new(page: Page) -> Self {
        ChromiumControl {
            page,
            task: tokio::sync::Mutex::new(None),
        }
    }

    async fn ack(&self, session_id: i64) {
        let _ = self
            .page
            .execute(ScreencastFrameAckParams::new(session_id))
            .await;
    }

    async fn dispatch(&self, method: &str, params: Value) -> DriverResult<()> {
        let field = |key: &str| params.get(key).cloned().unwrap_or(Value::Null);
        let text_value = |key: &str| field(key).as_str().map(str::to_owned);
        match method {
            "Input.dispatchMouseEvent" => {
                let kind = DispatchMouseEventType::from_str(
                    text_value("type").as_deref().unwrap_or("mouseMoved"),
                )
                .map_err(|error| error.to_string())?;
                let x = field("x").as_f64().unwrap_or(0.0);
                let y = field("y").as_f64().unwrap_or(0.0);
                let mut builder = DispatchMouseEventParams::builder().r#type(kind).x(x).y(y);
                if let Some(modifiers) = field("modifiers").as_i64() {
                    builder = builder.modifiers(modifiers);
                }
                if let Some(button) = text_value("button")
                    && let Ok(parsed) = MouseButton::from_str(&button)
                {
                    builder = builder.button(parsed);
                }
                if let Some(buttons) = field("buttons").as_i64() {
                    builder = builder.buttons(buttons);
                }
                if let Some(click_count) = field("clickCount").as_i64() {
                    builder = builder.click_count(click_count);
                }
                if let Some(delta_x) = field("deltaX").as_f64() {
                    builder = builder.delta_x(delta_x);
                }
                if let Some(delta_y) = field("deltaY").as_f64() {
                    builder = builder.delta_y(delta_y);
                }
                self.page
                    .execute(builder.build().map_err(|error| error.to_string())?)
                    .await
                    .map_err(|error| error.to_string())?;
                Ok(())
            }
            "Input.dispatchKeyEvent" => {
                let kind = DispatchKeyEventType::from_str(
                    text_value("type").as_deref().unwrap_or("rawKeyDown"),
                )
                .map_err(|error| error.to_string())?;
                let mut builder = DispatchKeyEventParams::builder().r#type(kind);
                if let Some(key) = text_value("key") {
                    builder = builder.key(key);
                }
                if let Some(code) = text_value("code") {
                    builder = builder.code(code);
                }
                if let Some(vk) = field("windowsVirtualKeyCode").as_i64() {
                    builder = builder.windows_virtual_key_code(vk);
                }
                if let Some(vk) = field("nativeVirtualKeyCode").as_i64() {
                    builder = builder.native_virtual_key_code(vk);
                }
                if let Some(modifiers) = field("modifiers").as_i64() {
                    builder = builder.modifiers(modifiers);
                }
                if let Some(text) = text_value("text") {
                    builder = builder.text(text.clone()).unmodified_text(text);
                }
                self.page
                    .execute(builder.build().map_err(|error| error.to_string())?)
                    .await
                    .map_err(|error| error.to_string())?;
                Ok(())
            }
            "Input.insertText" => {
                let text = text_value("text").unwrap_or_default();
                if !text.is_empty() {
                    self.page
                        .execute(InsertTextParams::new(text))
                        .await
                        .map_err(|error| error.to_string())?;
                }
                Ok(())
            }
            "Page.stopScreencast" => {
                let _ = self.page.execute(StopScreencastParams {}).await;
                Ok(())
            }
            "Page.screencastFrameAck" => {
                let session_id = field("sessionId").as_i64().unwrap_or(0);
                self.ack(session_id).await;
                Ok(())
            }
            other => Err(format!("unsupported CDP method: {other}")),
        }
    }
}

impl CdpControl for ChromiumControl {
    fn start_screencast(
        &self,
        width: u32,
        height: u32,
        on_frame: FrameCallback,
    ) -> BoxFuture<'_, DriverResult<()>> {
        Box::pin(async move {
            let mut events = self
                .page
                .event_listener::<EventScreencastFrame>()
                .await
                .map_err(|error| error.to_string())?;
            let handle = tokio::spawn(async move {
                while let Some(event) = events.next().await {
                    let data: String = AsRef::<str>::as_ref(&event.data).to_owned();
                    on_frame(data, event.session_id);
                }
            });
            let params = StartScreencastParams::builder()
                .format(StartScreencastFormat::Jpeg)
                .quality(70)
                .max_width(width as i64)
                .max_height(height as i64)
                .every_nth_frame(1)
                .build();
            let result = self
                .page
                .execute(params)
                .await
                .map_err(|error| error.to_string());
            if let Err(error) = result {
                handle.abort();
                return Err(error);
            }
            *self.task.lock().await = Some(handle);
            Ok(())
        })
    }

    fn stop_screencast(&self) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            let _ = self.page.execute(StopScreencastParams {}).await;
            if let Some(handle) = self.task.lock().await.take() {
                handle.abort();
            }
        })
    }

    fn detach(&self) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            let _ = self.page.execute(StopScreencastParams {}).await;
            if let Some(handle) = self.task.lock().await.take() {
                handle.abort();
            }
        })
    }

    fn send<'a>(&'a self, method: &'a str, params: Value) -> BoxFuture<'a, DriverResult<()>> {
        Box::pin(async move { self.dispatch(method, params).await })
    }
}
