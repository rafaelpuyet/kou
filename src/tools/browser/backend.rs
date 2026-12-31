//! Test seam: the session drives any browser through these traits. The real implementation
//! lives in `chromium*.rs`; tests provide doubles without starting Chrome.
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use serde::Serialize;
use serde_json::Value;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
pub type DriverResult<T> = Result<T, String>;

#[derive(Debug, Clone, Default)]
pub struct NavResult {
    pub status: Option<u16>,
    /// The navigation only changed the fragment of the current document.
    pub same_document: bool,
}

#[derive(Debug, Clone)]
pub struct ActTarget {
    pub selector: Option<String>,
    pub frame: usize,
    pub at: Option<(f64, f64)>,
}

#[derive(Debug, Clone)]
pub struct DialogSpec {
    pub accept: bool,
    pub text: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DialogSeen {
    #[serde(rename = "type")]
    pub dialog_type: String,
    pub message: String,
    pub accepted: bool,
}

#[derive(Debug, Clone, Default)]
pub struct ScreenshotRequest {
    pub full_page: bool,
    pub mask_selectors: Vec<(usize, String)>,
    pub mask_input_indices: Vec<(usize, Vec<usize>)>,
    pub mask_texts: Vec<(usize, String)>,
}

pub type FrameCallback = Arc<dyn Fn(String, i64) + Send + Sync>;

/// CDP escape hatch used by the live handoff view: screencast frames out and input events in.
pub trait CdpControl: Send + Sync {
    fn start_screencast(
        &self,
        width: u32,
        height: u32,
        on_frame: FrameCallback,
    ) -> BoxFuture<'_, DriverResult<()>>;
    fn stop_screencast(&self) -> BoxFuture<'_, ()>;
    fn detach(&self) -> BoxFuture<'_, ()>;
    fn send<'a>(&'a self, method: &'a str, params: Value) -> BoxFuture<'a, DriverResult<()>>;
}

pub trait PageDriver: Send + Sync {
    fn url(&self) -> BoxFuture<'_, String>;
    fn title(&self) -> BoxFuture<'_, String>;
    fn goto<'a>(&'a self, url: &'a str, timeout_ms: u64) -> BoxFuture<'a, DriverResult<NavResult>>;
    fn close(&self) -> BoxFuture<'_, ()>;
    fn is_closed(&self) -> bool;
    fn set_default_timeout(&self, timeout_ms: u64);
    fn wait_for_load_state<'a>(&'a self, state: &'a str, timeout_ms: u64) -> BoxFuture<'a, ()>;
    fn frame_urls(&self) -> BoxFuture<'_, Vec<String>>;
    fn evaluate_owned(
        &self,
        frame: usize,
        expression: String,
    ) -> BoxFuture<'_, DriverResult<Value>>;

    fn evaluate<'a>(
        &'a self,
        frame: usize,
        expression: &'a str,
    ) -> BoxFuture<'a, DriverResult<Value>> {
        let owned = expression.to_owned();
        Box::pin(async move { self.evaluate_owned(frame, owned).await })
    }

    fn evaluate_js<'a>(&'a self, source: &'a str) -> BoxFuture<'a, DriverResult<Value>> {
        self.evaluate(0, source)
    }

    fn go_back(&self) -> BoxFuture<'_, DriverResult<()>>;
    fn click<'a>(
        &'a self,
        target: &'a ActTarget,
        dialog: Option<DialogSpec>,
    ) -> BoxFuture<'a, DriverResult<Option<DialogSeen>>>;
    fn fill<'a>(
        &'a self,
        target: &'a ActTarget,
        value: &'a str,
    ) -> BoxFuture<'a, DriverResult<String>>;
    fn select<'a>(
        &'a self,
        target: &'a ActTarget,
        value: &'a str,
    ) -> BoxFuture<'a, DriverResult<()>>;
    fn upload<'a>(
        &'a self,
        target: &'a ActTarget,
        path: &'a str,
    ) -> BoxFuture<'a, DriverResult<()>>;
    fn hover<'a>(&'a self, target: &'a ActTarget) -> BoxFuture<'a, DriverResult<()>>;
    fn scroll<'a>(
        &'a self,
        target: Option<&'a ActTarget>,
        amount: i64,
    ) -> BoxFuture<'a, DriverResult<Option<String>>>;
    fn wheel(&self, x: f64, y: f64, delta_y: i64) -> BoxFuture<'_, DriverResult<()>>;
    fn press<'a>(&'a self, key: &'a str) -> BoxFuture<'a, DriverResult<()>>;
    fn screenshot<'a>(
        &'a self,
        request: &'a ScreenshotRequest,
    ) -> BoxFuture<'a, DriverResult<Vec<u8>>>;
    fn viewport_size(&self) -> BoxFuture<'_, Option<(f64, f64)>> {
        Box::pin(async move {
            let value = self
                .evaluate_owned(
                    0,
                    "({ width: window.innerWidth, height: window.innerHeight })".to_owned(),
                )
                .await
                .ok()?;
            let width = value.get("width")?.as_f64()?;
            let height = value.get("height")?.as_f64()?;
            Some((width, height))
        })
    }
    fn live_control(&self) -> BoxFuture<'_, DriverResult<Arc<dyn CdpControl>>> {
        Box::pin(async { Err("live control is not available for this page".to_owned()) })
    }

    fn selector_exists<'a>(&'a self, frame: usize, selector: &'a str) -> BoxFuture<'a, bool> {
        let expression = format!(
            "!!document.querySelector({})",
            serde_json::to_string(selector).unwrap_or_else(|_| "\"\"".to_owned())
        );
        Box::pin(async move {
            matches!(
                self.evaluate_owned(frame, expression).await,
                Ok(Value::Bool(true))
            )
        })
    }

    fn selector_matches<'a>(
        &'a self,
        frame: usize,
        field_selector: &'a str,
        selector: &'a str,
    ) -> BoxFuture<'a, bool> {
        let expression = format!(
            "(() => {{ const el = document.querySelector({}); return !!el && el.matches({}); }})()",
            serde_json::to_string(field_selector).unwrap_or_else(|_| "\"\"".to_owned()),
            serde_json::to_string(selector).unwrap_or_else(|_| "\"\"".to_owned())
        );
        Box::pin(async move {
            matches!(
                self.evaluate_owned(frame, expression).await,
                Ok(Value::Bool(true))
            )
        })
    }

    fn input_values(&self, frame: usize) -> BoxFuture<'_, Vec<String>> {
        Box::pin(async move {
            let value = self
                .evaluate_owned(
                    frame,
                    "Array.from(document.querySelectorAll(\"input, textarea, select\")).map((el) => el.value)"
                        .to_owned(),
                )
                .await;
            match value {
                Ok(Value::Array(items)) => items
                    .into_iter()
                    .filter_map(|item| item.as_str().map(str::to_owned))
                    .collect(),
                _ => Vec::new(),
            }
        })
    }
}

pub trait BrowserDriver: Send + Sync {
    fn new_page(&self) -> BoxFuture<'_, DriverResult<Arc<dyn PageDriver>>>;
    fn pages(&self) -> BoxFuture<'_, Vec<Arc<dyn PageDriver>>>;
    fn is_connected(&self) -> bool;
    fn close(&self) -> BoxFuture<'_, ()>;
}

pub fn page_id(page: &Arc<dyn PageDriver>) -> usize {
    Arc::as_ptr(page) as *const () as usize
}
