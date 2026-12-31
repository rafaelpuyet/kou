use std::sync::Arc;
use std::time::Duration;

use chromiumoxide::cdp::browser_protocol::input::{
    DispatchKeyEventType, DispatchMouseEventParams, DispatchMouseEventType,
};
use chromiumoxide::page::ScreenshotParams;
use serde_json::{Value, json};

use super::backend::{ActTarget, CdpControl, DriverResult, PageDriver, ScreenshotRequest};
use super::chromium_control::ChromiumControl;
use super::chromium_input::{json_string, key_definition, key_event_params};
use super::chromium_page::ChromiumPage;

impl ChromiumPage {
    pub(crate) async fn scroll_impl(
        &self,
        target: Option<&ActTarget>,
        amount: i64,
    ) -> DriverResult<Option<String>> {
        if let Some(target) = target {
            if let Some((x, y)) = target.at {
                return self.wheel_impl(x, y, amount).await.map(|_| None);
            }
            let selector = target
                .selector
                .as_deref()
                .ok_or_else(|| "scroll requires selector".to_owned())?;
            let script = format!(
                "(() => {{ const el = document.querySelector({}); if (el) el.scrollIntoView({{block:\"center\"}}); }})()",
                json_string(selector)
            );
            self.eval_value(target.frame, &script).await?;
            return Ok(None);
        }
        let script = format!("(() => {{ window.scrollBy(0, {amount}); }})()");
        self.eval_value(0, &script).await?;
        tokio::time::sleep(Duration::from_millis(300)).await;
        let value = self
            .eval_value(0, "[window.scrollY, document.documentElement.scrollHeight]")
            .await?;
        let scroll_y = value.get(0).and_then(Value::as_f64).unwrap_or(0.0);
        let height = value.get(1).and_then(Value::as_f64).unwrap_or(0.0);
        Ok(Some(format!(
            "{}/{}",
            scroll_y.round() as i64,
            height.round() as i64
        )))
    }

    pub(crate) async fn wheel_impl(&self, x: f64, y: f64, delta_y: i64) -> DriverResult<()> {
        let params = DispatchMouseEventParams::builder()
            .r#type(DispatchMouseEventType::MouseWheel)
            .x(x)
            .y(y)
            .delta_x(0.0)
            .delta_y(delta_y as f64)
            .build()?;
        self.page
            .execute(params)
            .await
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    pub(crate) async fn press_impl(&self, key: &str) -> DriverResult<()> {
        let mut parts: Vec<&str> = key.split('+').collect();
        let main = parts.pop().unwrap_or("").trim();
        let mut modifiers = 0i64;
        for part in parts {
            match part.trim().to_lowercase().as_str() {
                "control" | "ctrl" => modifiers |= 2,
                "alt" => modifiers |= 1,
                "meta" | "cmd" | "command" => modifiers |= 4,
                "shift" => modifiers |= 8,
                _ => {}
            }
        }
        let (key_name, code, vk, mut text) = key_definition(main);
        if modifiers & (1 | 2 | 4) != 0 {
            text = None;
        }
        let down_type = if text.is_some() {
            DispatchKeyEventType::KeyDown
        } else {
            DispatchKeyEventType::RawKeyDown
        };
        let down = key_event_params(down_type, &key_name, &code, vk, modifiers, text)?;
        self.page
            .execute(down)
            .await
            .map_err(|error| error.to_string())?;
        let up = key_event_params(
            DispatchKeyEventType::KeyUp,
            &key_name,
            &code,
            vk,
            modifiers,
            None,
        )?;
        self.page
            .execute(up)
            .await
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    pub(crate) async fn screenshot_impl(
        &self,
        request: &ScreenshotRequest,
    ) -> DriverResult<Vec<u8>> {
        let frame_count = self.frame_urls().await.len().max(1);
        let mut masked_frames = Vec::new();
        for frame in 0..frame_count {
            let selectors: Vec<String> = request
                .mask_selectors
                .iter()
                .filter(|(index, _)| *index == frame)
                .map(|(_, selector)| selector.clone())
                .collect();
            let inputs: Vec<usize> = request
                .mask_input_indices
                .iter()
                .filter(|(index, _)| *index == frame)
                .flat_map(|(_, indices)| indices.clone())
                .collect();
            let texts: Vec<String> = request
                .mask_texts
                .iter()
                .filter(|(index, _)| *index == frame)
                .map(|(_, secret)| secret.clone())
                .collect();
            if selectors.is_empty() && inputs.is_empty() && texts.is_empty() {
                continue;
            }
            let mask_config = json!({
                "selectors": selectors,
                "inputs": inputs,
                "texts": texts,
            });
            let script = format!(
                "(() => {{ const cfg = {mask_config}; const add = (el) => {{ if (!el) return; const r = el.getBoundingClientRect(); \
                 const div = document.createElement(\"div\"); div.setAttribute(\"data-kou-mask\", \"1\"); div.style.position = \"absolute\"; \
                 div.style.left = (r.left + window.scrollX) + \"px\"; div.style.top = (r.top + window.scrollY) + \"px\"; \
                 div.style.width = Math.max(1, r.width) + \"px\"; div.style.height = Math.max(1, r.height) + \"px\"; \
                 div.style.background = \"#888888\"; div.style.zIndex = \"2147483647\"; div.style.pointerEvents = \"none\"; \
                 document.documentElement.appendChild(div); }}; \
                 for (const sel of cfg.selectors) document.querySelectorAll(sel).forEach(add); \
                 const boxes = Array.from(document.querySelectorAll(\"input, textarea, select\")); \
                 for (const index of cfg.inputs) add(boxes[index]); \
                 for (const secret of cfg.texts) {{ for (const el of Array.from(document.querySelectorAll(\"*\"))) {{ \
                 if (!el.children.length && (el.textContent || \"\").includes(secret)) add(el); }} }} }})()"
            );
            if self.eval_value(frame, &script).await.is_ok() {
                masked_frames.push(frame);
            }
        }
        let params = ScreenshotParams::builder()
            .full_page(request.full_page)
            .build();
        let result = self.page.screenshot(params).await;
        for frame in masked_frames {
            let _ = self
                .eval_value(
                    frame,
                    "document.querySelectorAll(\"[data-kou-mask]\").forEach((el) => el.remove())",
                )
                .await;
        }
        result.map_err(|error| error.to_string())
    }

    pub(crate) async fn live_control_impl(&self) -> DriverResult<Arc<dyn CdpControl>> {
        Ok(Arc::new(ChromiumControl::new(self.page.clone())))
    }
}
