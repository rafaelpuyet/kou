use std::time::Duration;

use chromiumoxide::cdp::browser_protocol::dom::SetFileInputFilesParams;
use chromiumoxide::cdp::browser_protocol::input::{DispatchMouseEventType, MouseButton};
use serde_json::Value;

use super::backend::{ActTarget, DialogSeen, DialogSpec, DriverResult};
use super::chromium_input::{json_string, mouse_params};
use super::chromium_page::ChromiumPage;

impl ChromiumPage {
    pub(crate) async fn click_impl(
        &self,
        target: &ActTarget,
        dialog: Option<DialogSpec>,
    ) -> DriverResult<Option<DialogSeen>> {
        {
            let mut guard = self
                .dialog
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.spec = dialog;
            guard.seen = None;
        }
        if let Some((x, y)) = target.at {
            self.page
                .execute(mouse_params(
                    DispatchMouseEventType::MouseMoved,
                    x,
                    y,
                    None,
                    None,
                    None,
                )?)
                .await
                .map_err(|error| error.to_string())?;
            self.page
                .execute(mouse_params(
                    DispatchMouseEventType::MousePressed,
                    x,
                    y,
                    Some(MouseButton::Left),
                    Some(1),
                    Some(1),
                )?)
                .await
                .map_err(|error| error.to_string())?;
            self.page
                .execute(mouse_params(
                    DispatchMouseEventType::MouseReleased,
                    x,
                    y,
                    Some(MouseButton::Left),
                    Some(0),
                    Some(1),
                )?)
                .await
                .map_err(|error| error.to_string())?;
        } else {
            let selector = target
                .selector
                .as_deref()
                .ok_or_else(|| "click requires ref, selector or at".to_owned())?;
            if target.frame != 0 {
                let script = format!(
                    "(() => {{ const el = document.querySelector({}); if (!el) throw new Error(\"element not found\"); el.click(); }})()",
                    json_string(selector)
                );
                self.eval_value(target.frame, &script).await?;
            } else {
                let script = format!(
                    "(() => {{ const el = document.querySelector({}); if (!el) return null; el.scrollIntoView({{block:\"center\",inline:\"center\"}}); const r = el.getBoundingClientRect(); return {{ x: r.left + r.width / 2, y: r.top + r.height / 2 }}; }})()",
                    json_string(selector)
                );
                let value = self.eval_value(0, &script).await?;
                let x = value.get("x").and_then(Value::as_f64);
                let y = value.get("y").and_then(Value::as_f64);
                let (Some(x), Some(y)) = (x, y) else {
                    return Err(format!("click: element not found for selector {selector}"));
                };
                self.page
                    .execute(mouse_params(
                        DispatchMouseEventType::MouseMoved,
                        x,
                        y,
                        None,
                        None,
                        None,
                    )?)
                    .await
                    .map_err(|error| error.to_string())?;
                self.page
                    .execute(mouse_params(
                        DispatchMouseEventType::MousePressed,
                        x,
                        y,
                        Some(MouseButton::Left),
                        Some(1),
                        Some(1),
                    )?)
                    .await
                    .map_err(|error| error.to_string())?;
                self.page
                    .execute(mouse_params(
                        DispatchMouseEventType::MouseReleased,
                        x,
                        y,
                        Some(MouseButton::Left),
                        Some(0),
                        Some(1),
                    )?)
                    .await
                    .map_err(|error| error.to_string())?;
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        let mut guard = self
            .dialog
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.spec = None;
        Ok(guard.seen.take())
    }

    pub(crate) async fn fill_impl(&self, target: &ActTarget, value: &str) -> DriverResult<String> {
        let selector = target
            .selector
            .as_deref()
            .ok_or_else(|| "fill requires selector".to_owned())?;
        let script = format!(
            "(() => {{ const el = document.querySelector({sel}); if (!el) throw new Error(\"element not found\"); const val = {val}; \
             if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {{ el.focus(); \
             const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; \
             const setter = Object.getOwnPropertyDescriptor(proto, \"value\").set; setter.call(el, val); \
             el.dispatchEvent(new Event(\"input\", {{bubbles:true}})); el.dispatchEvent(new Event(\"change\", {{bubbles:true}})); return el.value; }} \
             if (el.isContentEditable) {{ el.focus(); el.innerText = val; el.dispatchEvent(new Event(\"input\", {{bubbles:true}})); return el.innerText; }} \
             throw new Error(\"element is not fillable\"); }})()",
            sel = json_string(selector),
            val = json_string(value)
        );
        match self.eval_value(target.frame, &script).await? {
            Value::String(read) => Ok(read),
            other => Ok(other.as_str().unwrap_or(value).to_owned()),
        }
    }

    pub(crate) async fn select_impl(&self, target: &ActTarget, value: &str) -> DriverResult<()> {
        let selector = target
            .selector
            .as_deref()
            .ok_or_else(|| "select requires selector".to_owned())?;
        let script = format!(
            "(() => {{ const el = document.querySelector({sel}); if (!el || el.tagName !== \"SELECT\") throw new Error(\"select not found\"); \
             const opts = Array.from(el.options); const target = {val}; const match = opts.find((o) => o.value === target || (o.textContent || \"\").trim() === target); \
             if (!match) throw new Error(\"option not found\"); el.value = match.value; el.dispatchEvent(new Event(\"input\", {{bubbles:true}})); el.dispatchEvent(new Event(\"change\", {{bubbles:true}})); }})()",
            sel = json_string(selector),
            val = json_string(value)
        );
        self.eval_value(target.frame, &script).await?;
        Ok(())
    }

    pub(crate) async fn upload_impl(&self, target: &ActTarget, path: &str) -> DriverResult<()> {
        let selector = target
            .selector
            .as_deref()
            .ok_or_else(|| "upload requires selector".to_owned())?;
        let expression = format!("document.querySelector({})", json_string(selector));
        let object_id = self.eval_object_id(target.frame, &expression).await?;
        let params = SetFileInputFilesParams::builder()
            .files(vec![path.to_owned()])
            .object_id(object_id)
            .build()
            .map_err(|error| error.to_string())?;
        self.page
            .execute(params)
            .await
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    pub(crate) async fn hover_impl(&self, target: &ActTarget) -> DriverResult<()> {
        let selector = target
            .selector
            .as_deref()
            .ok_or_else(|| "hover requires selector".to_owned())?;
        if target.frame != 0 {
            let script = format!(
                "(() => {{ const el = document.querySelector({}); if (!el) throw new Error(\"element not found\"); el.dispatchEvent(new MouseEvent(\"mouseover\", {{bubbles:true}})); }})()",
                json_string(selector)
            );
            self.eval_value(target.frame, &script).await?;
            return Ok(());
        }
        let script = format!(
            "(() => {{ const el = document.querySelector({}); if (!el) return null; el.scrollIntoView({{block:\"center\",inline:\"center\"}}); const r = el.getBoundingClientRect(); return {{ x: r.left + r.width / 2, y: r.top + r.height / 2 }}; }})()",
            json_string(selector)
        );
        let value = self.eval_value(0, &script).await?;
        let (Some(x), Some(y)) = (
            value.get("x").and_then(Value::as_f64),
            value.get("y").and_then(Value::as_f64),
        ) else {
            return Err(format!("hover: element not found for selector {selector}"));
        };
        self.page
            .execute(mouse_params(
                DispatchMouseEventType::MouseMoved,
                x,
                y,
                None,
                None,
                None,
            )?)
            .await
            .map_err(|error| error.to_string())?;
        Ok(())
    }
}
