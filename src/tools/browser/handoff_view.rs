use std::sync::Arc;

use axum::extract::ws::{CloseFrame, Message, WebSocket};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Map, Value, json};
use tokio::sync::{mpsc, watch};

use super::backend::{BoxFuture, CdpControl};

pub trait HandoffSocket: Send + Sync {
    fn send_json(&self, value: &Value);
    fn close(&self, code: Option<u16>);
    fn recv(&self) -> BoxFuture<'_, Option<String>>;
}

fn text(map: &Map<String, Value>, key: &str) -> String {
    map.get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned()
}

fn finite(map: &Map<String, Value>, key: &str, fallback: f64) -> f64 {
    map.get(key)
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
        .unwrap_or(fallback)
}

fn printable_key_text(key: &str, modifiers: i64) -> String {
    if key.chars().count() != 1 {
        return String::new();
    }
    let alt = modifiers & 1 != 0;
    let ctrl = modifiers & 2 != 0;
    let meta = modifiers & 4 != 0;
    // AltGr arrives as Ctrl+Alt; Ctrl- or Alt-only combinations stay shortcuts.
    if meta || alt != ctrl {
        String::new()
    } else {
        key.to_owned()
    }
}

pub(crate) async fn dispatch_input(control: &Arc<dyn CdpControl>, map: &Map<String, Value>) {
    match text(map, "type").as_str() {
        "mouse" => {
            let action = text(map, "action");
            let event = match action.as_str() {
                "down" => "mousePressed",
                "up" => "mouseReleased",
                _ => "mouseMoved",
            };
            let raw_button = text(map, "button");
            let button = if raw_button == "right" || raw_button == "middle" {
                raw_button.as_str()
            } else if raw_button == "none" || (action == "move" && raw_button.is_empty()) {
                "none"
            } else {
                "left"
            };
            let buttons = match button {
                "left" => 1,
                "right" => 2,
                "middle" => 4,
                _ => 0,
            };
            let click_count = if action == "move" {
                0
            } else {
                finite(map, "clickCount", 1.0).round().max(1.0) as i64
            };
            let _ = control
                .send(
                    "Input.dispatchMouseEvent",
                    json!({
                        "type": event,
                        "x": finite(map, "x", 0.0),
                        "y": finite(map, "y", 0.0),
                        "button": button,
                        "buttons": buttons,
                        "clickCount": click_count,
                    }),
                )
                .await;
        }
        "wheel" => {
            let _ = control
                .send(
                    "Input.dispatchMouseEvent",
                    json!({
                        "type": "mouseWheel",
                        "x": finite(map, "x", 0.0),
                        "y": finite(map, "y", 0.0),
                        "deltaX": finite(map, "deltaX", 0.0),
                        "deltaY": finite(map, "deltaY", 0.0),
                    }),
                )
                .await;
        }
        "text" => {
            let value = text(map, "text");
            if !value.is_empty() {
                let _ = control
                    .send("Input.insertText", json!({ "text": value }))
                    .await;
            }
        }
        "key" => {
            let action = text(map, "action");
            let key = text(map, "key");
            let code = text(map, "code");
            let vk = finite(map, "vk", 0.0).round() as i64;
            let modifiers = finite(map, "modifiers", 0.0).round() as i64;
            let typed = text(map, "text");
            let down = action != "up";
            let fallback = if down && typed.is_empty() && key != "Enter" {
                printable_key_text(&key, modifiers)
            } else {
                String::new()
            };
            let enter_text = if !typed.is_empty() || !down {
                typed
            } else if key == "Enter" {
                "\r".to_owned()
            } else {
                fallback
            };
            let event = if !down {
                "keyUp"
            } else if !enter_text.is_empty() {
                "keyDown"
            } else {
                "rawKeyDown"
            };
            let mut params = json!({
                "type": event,
                "key": key,
                "code": code,
                "windowsVirtualKeyCode": vk,
                "nativeVirtualKeyCode": vk,
                "modifiers": modifiers,
            });
            if down && !enter_text.is_empty() {
                params["text"] = json!(enter_text);
                params["unmodifiedText"] = json!(enter_text);
            }
            let _ = control.send("Input.dispatchKeyEvent", params).await;
        }
        _ => {}
    }
}

enum Outgoing {
    Text(String),
    Close(Option<u16>),
}

struct AxumSocket {
    out: mpsc::UnboundedSender<Outgoing>,
    incoming: tokio::sync::Mutex<mpsc::UnboundedReceiver<String>>,
    closed: watch::Receiver<bool>,
    closed_tx: watch::Sender<bool>,
}

impl HandoffSocket for AxumSocket {
    fn send_json(&self, value: &Value) {
        if let Ok(text) = serde_json::to_string(value) {
            let _ = self.out.send(Outgoing::Text(text));
        }
    }

    fn close(&self, code: Option<u16>) {
        let _ = self.closed_tx.send(true);
        let _ = self.out.send(Outgoing::Close(code));
    }

    fn recv(&self) -> BoxFuture<'_, Option<String>> {
        Box::pin(async move {
            let mut guard = self.incoming.lock().await;
            let mut closed = self.closed.clone();
            if *closed.borrow() {
                return None;
            }
            tokio::select! {
                value = guard.recv() => value,
                _ = closed.changed() => None,
            }
        })
    }
}

/// Bridges an upgraded websocket into the hub's viewer socket abstraction.
pub fn axum_socket(socket: WebSocket) -> Arc<dyn HandoffSocket> {
    let (mut sink, mut stream) = socket.split();
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Outgoing>();
    let (in_tx, in_rx) = mpsc::unbounded_channel::<String>();
    let (closed_tx, closed_rx) = watch::channel(false);
    let closed_by_task = closed_tx.clone();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                out = out_rx.recv() => match out {
                    Some(Outgoing::Text(text)) => {
                        if sink.send(Message::Text(text.into())).await.is_err() {
                            let _ = closed_by_task.send(true);
                            break;
                        }
                    }
                    Some(Outgoing::Close(code)) => {
                        let frame = code.map(|code| CloseFrame { code, reason: "".into() });
                        let _ = sink.send(Message::Close(frame)).await;
                        let _ = closed_by_task.send(true);
                        break;
                    }
                    None => break,
                },
                incoming = stream.next() => match incoming {
                    Some(Ok(Message::Text(text))) => {
                        let _ = in_tx.send(text.to_string());
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => {
                        let _ = closed_by_task.send(true);
                        break;
                    }
                    _ => {}
                },
            }
        }
    });
    Arc::new(AxumSocket {
        out: out_tx,
        incoming: tokio::sync::Mutex::new(in_rx),
        closed: closed_rx,
        closed_tx,
    })
}
