use std::time::{Duration, Instant};

use chromiumoxide::cdp::browser_protocol::page::{
    FrameId, GetNavigationHistoryParams, NavigateParams, NavigateToHistoryEntryParams,
};
use chromiumoxide::cdp::js_protocol::runtime::{EvaluateParams, ExecutionContextId};
use serde_json::Value;

use super::backend::{DriverResult, NavResult};
use super::chromium_page::ChromiumPage;

fn same_document_navigation(before: &str, after: &str) -> bool {
    let (Ok(mut from), Ok(mut to)) = (url::Url::parse(before), url::Url::parse(after)) else {
        return false;
    };
    if !matches!(to.scheme(), "http" | "https") {
        return false;
    }
    let same_without_fragment = {
        from.set_fragment(None);
        to.set_fragment(None);
        from == to
    };
    let has_fragment = url::Url::parse(after)
        .map(|url| url.fragment().is_some())
        .unwrap_or(false);
    same_without_fragment && has_fragment
}

impl ChromiumPage {
    pub(crate) async fn ordered_frames(&self) -> Vec<FrameId> {
        let mut frames = Vec::new();
        if let Ok(Some(main)) = self.page.mainframe().await {
            frames.push(main);
        }
        if let Ok(others) = self.page.frames().await {
            for id in others {
                if !frames.contains(&id) {
                    frames.push(id);
                }
            }
        }
        frames
    }

    async fn frame_context(&self, frame: usize) -> DriverResult<Option<ExecutionContextId>> {
        if frame == 0 {
            return Ok(None);
        }
        let frames = self.ordered_frames().await;
        let Some(frame_id) = frames.get(frame).cloned() else {
            return Err(format!("frame {frame} is gone; call find again"));
        };
        let context = self
            .page
            .frame_execution_context(frame_id)
            .await
            .map_err(|error| error.to_string())?;
        match context {
            Some(context) => Ok(Some(context)),
            None => Err(format!("frame {frame} is not available")),
        }
    }

    pub(crate) async fn eval_value(&self, frame: usize, expression: &str) -> DriverResult<Value> {
        let context = self.frame_context(frame).await?;
        let mut params = EvaluateParams::new(expression);
        params.return_by_value = Some(true);
        params.await_promise = Some(true);
        params.context_id = context;
        params.allow_unsafe_eval_blocked_by_csp = Some(true);
        let result = self
            .page
            .evaluate_expression(params)
            .await
            .map_err(|error| error.to_string())?;
        Ok(result.value().cloned().unwrap_or(Value::Null))
    }

    pub(crate) async fn eval_object_id(
        &self,
        frame: usize,
        expression: &str,
    ) -> DriverResult<String> {
        let context = self.frame_context(frame).await?;
        let mut params = EvaluateParams::new(expression);
        params.return_by_value = Some(false);
        params.await_promise = Some(true);
        params.context_id = context;
        let result = self
            .page
            .evaluate_expression(params)
            .await
            .map_err(|error| error.to_string())?;
        result
            .object()
            .object_id
            .as_ref()
            .map(|id| id.as_ref().to_owned())
            .ok_or_else(|| "element was not found".to_owned())
    }

    async fn wait_document(&self, timeout_ms: u64, token: Option<&str>) -> DriverResult<()> {
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        loop {
            if Instant::now() >= deadline {
                return Err("navigation timed out".to_owned());
            }
            let expression = match token {
                Some(token) => format!(
                    "typeof window[{}] === \"undefined\" && (document.readyState === \"interactive\" || document.readyState === \"complete\")",
                    serde_json::to_string(token).unwrap_or_else(|_| "\"\"".to_owned())
                ),
                None => "(document.readyState === \"interactive\" || document.readyState === \"complete\")".to_owned(),
            };
            if matches!(self.eval_value(0, &expression).await, Ok(Value::Bool(true))) {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    pub(crate) async fn goto_impl(&self, url: &str, timeout_ms: u64) -> DriverResult<NavResult> {
        let before = self.page.url().await.ok().flatten().unwrap_or_default();
        let same_doc = same_document_navigation(&before, url);
        let token = "__kou_nav_token";
        if !same_doc {
            let _ = self
                .eval_value(0, &format!("window[\"{token}\"] = 1"))
                .await;
        }
        let params = NavigateParams::new(url);
        let response =
            tokio::time::timeout(Duration::from_millis(timeout_ms), self.page.execute(params))
                .await
                .map_err(|_| "navigation timed out".to_owned())?
                .map_err(|error| error.to_string())?;
        if let Some(error) = response.result.error_text {
            return Err(error);
        }
        if same_doc {
            return Ok(NavResult {
                status: None,
                same_document: true,
            });
        }
        self.wait_document(timeout_ms, Some(token)).await?;
        let status = self
            .eval_value(
                0,
                "(() => { const e = performance.getEntriesByType(\"navigation\")[0]; return e && typeof e.responseStatus === \"number\" && e.responseStatus > 0 ? e.responseStatus : null; })()",
            )
            .await
            .ok()
            .and_then(|value| value.as_u64())
            .map(|value| value as u16);
        Ok(NavResult {
            status,
            same_document: false,
        })
    }

    pub(crate) async fn wait_load_state_impl(&self, state: &str, timeout_ms: u64) {
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        let expression = if state == "domcontentloaded" {
            "document.readyState === \"interactive\" || document.readyState === \"complete\""
        } else {
            "document.readyState === \"complete\""
        };
        while Instant::now() < deadline {
            if matches!(self.eval_value(0, expression).await, Ok(Value::Bool(true))) {
                if state != "networkidle" {
                    return;
                }
                if self.network.idle_for(Duration::from_millis(500)) {
                    return;
                }
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    pub(crate) async fn go_back_impl(&self) -> DriverResult<()> {
        let history = self
            .page
            .execute(GetNavigationHistoryParams {})
            .await
            .map_err(|error| error.to_string())?;
        let index = history.result.current_index;
        if index <= 0 {
            return Ok(());
        }
        let Some(entry) = history.result.entries.get((index - 1) as usize).cloned() else {
            return Ok(());
        };
        self.page
            .execute(NavigateToHistoryEntryParams::new(entry.id))
            .await
            .map_err(|error| error.to_string())?;
        tokio::time::sleep(Duration::from_millis(120)).await;
        let _ = self.wait_document(self.timeout_ms(), None).await;
        Ok(())
    }
}
