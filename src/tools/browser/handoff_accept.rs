use std::sync::Arc;

use serde_json::{Value, json};

use super::backend::FrameCallback;
use super::handoff::{
    BrowserHandoffHub, HandoffCloseStatus, HandoffOutcome, PendingState, lock_pending, same_socket,
};
use super::handoff_view::{HandoffSocket, dispatch_input};

impl BrowserHandoffHub {
    pub async fn accept(&self, viewer: Arc<dyn HandoffSocket>, id: &str) {
        let (run_key, message) = {
            let mut guard = lock_pending(&self.inner);
            let Some(entry) = guard.as_mut() else {
                drop(guard);
                Self::reject(&viewer, "This request is no longer active.", 1008);
                return;
            };
            if entry.id != id {
                drop(guard);
                Self::reject(&viewer, "This request is no longer active.", 1008);
                return;
            }
            if entry.state == PendingState::Connected {
                drop(guard);
                Self::reject(&viewer, "Another viewer is already connected.", 1009);
                return;
            }
            entry.state = PendingState::Connected;
            entry.viewer = Some(viewer.clone());
            entry.generation += 1;
            (entry.run_key.clone(), entry.message.clone())
        };
        let page = match self.inner.browser.get_page(&run_key).await {
            Ok(page) => page,
            Err(_) => {
                self.fail_viewer(id, &viewer).await;
                return;
            }
        };
        let size = page.viewport_size().await.unwrap_or((800.0, 600.0));
        let control = match page.live_control().await {
            Ok(control) => control,
            Err(_) => {
                self.fail_viewer(id, &viewer).await;
                return;
            }
        };
        let still_connected = {
            let mut guard = lock_pending(&self.inner);
            match guard.as_mut() {
                Some(entry)
                    if entry.id == id
                        && entry.state == PendingState::Connected
                        && entry
                            .viewer
                            .as_ref()
                            .map(|current| same_socket(current, &viewer))
                            .unwrap_or(false) =>
                {
                    entry.control = Some(control.clone());
                    true
                }
                _ => false,
            }
        };
        if !still_connected {
            viewer.close(Some(1011));
            return;
        }
        let width = size.0.round().max(1.0) as u32;
        let height = size.1.round().max(1.0) as u32;
        viewer.send_json(&json!({
            "type": "ready",
            "width": width,
            "height": height,
            "message": message,
        }));
        let viewer_for_frame = viewer.clone();
        let control_for_frame = control.clone();
        let on_frame: FrameCallback = Arc::new(move |data, session_id| {
            viewer_for_frame.send_json(&json!({"type": "frame", "data": data}));
            let control = control_for_frame.clone();
            tokio::spawn(async move {
                let _ = control
                    .send("Page.screencastFrameAck", json!({"sessionId": session_id}))
                    .await;
            });
        });
        if control
            .start_screencast(width, height, on_frame)
            .await
            .is_err()
        {
            self.fail_viewer(id, &viewer).await;
            return;
        }
        let hub = self.clone();
        let owned_id = id.to_owned();
        let viewer_for_loop = viewer.clone();
        tokio::spawn(async move {
            while let Some(raw) = viewer_for_loop.recv().await {
                hub.on_message(&owned_id, &viewer_for_loop, &raw).await;
            }
            hub.viewer_closed(&owned_id, &viewer_for_loop).await;
        });
    }

    async fn fail_viewer(&self, id: &str, viewer: &Arc<dyn HandoffSocket>) {
        let control = {
            let mut guard = lock_pending(&self.inner);
            match guard.as_mut() {
                Some(entry)
                    if entry.id == id
                        && entry
                            .viewer
                            .as_ref()
                            .map(|current| same_socket(current, viewer))
                            .unwrap_or(false) =>
                {
                    entry.viewer = None;
                    entry.state = PendingState::Waiting;
                    entry.control.take()
                }
                _ => None,
            }
        };
        if let Some(control) = control {
            control.stop_screencast().await;
            control.detach().await;
        }
        Self::reject(viewer, "Could not open the browser view.", 1011);
        self.arm_timer(id);
    }

    async fn on_message(&self, id: &str, viewer: &Arc<dyn HandoffSocket>, raw: &str) {
        let control = {
            let guard = lock_pending(&self.inner);
            match guard.as_ref() {
                Some(entry)
                    if entry.id == id
                        && entry.state == PendingState::Connected
                        && entry
                            .viewer
                            .as_ref()
                            .map(|current| same_socket(current, viewer))
                            .unwrap_or(false) =>
                {
                    entry.control.clone()
                }
                _ => return,
            }
        };
        let Ok(Value::Object(map)) = serde_json::from_str::<Value>(raw) else {
            return;
        };
        if map.get("type").and_then(Value::as_str) == Some("confirm") {
            self.finish(
                id,
                None,
                HandoffOutcome::Confirmed,
                HandoffCloseStatus::Confirmed,
            )
            .await;
            return;
        }
        if let Some(control) = control {
            dispatch_input(&control, &map).await;
        }
    }

    async fn viewer_closed(&self, id: &str, viewer: &Arc<dyn HandoffSocket>) {
        let control = {
            let mut guard = lock_pending(&self.inner);
            match guard.as_mut() {
                Some(entry)
                    if entry.id == id
                        && entry.state == PendingState::Connected
                        && entry
                            .viewer
                            .as_ref()
                            .map(|current| same_socket(current, viewer))
                            .unwrap_or(false) =>
                {
                    entry.viewer = None;
                    entry.state = PendingState::Waiting;
                    entry.control.take()
                }
                _ => None,
            }
        };
        if let Some(control) = control {
            control.stop_screencast().await;
            control.detach().await;
            // Leaving the viewer without confirming keeps the request alive and restarts the wait.
            self.arm_timer(id);
        }
    }
}
