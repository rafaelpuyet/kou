use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value, json};

use super::backend::{
    COMPUTER_UNAVAILABLE_MESSAGE, ComputerBackend, MAX_SCROLL_NOTCHES, clamp_scroll_notches,
};
use super::drag::run_drag;
use super::keys::{KeyStroke, ParsedKeyCombo, parse_key_combo};
use super::schema::{
    Action, ClickAction, DEFAULT_WAIT_MS, DOUBLE_CLICK_GAP_MS, MAX_WAIT_MS, MouseButton,
    ScrollAction,
};
use super::type_text::type_text;

pub fn assert_computer_available(backend: &dyn ComputerBackend) -> Result<(), String> {
    if backend.platform() != "win32" {
        return Err(format!(
            "{COMPUTER_UNAVAILABLE_MESSAGE} (platform: {})",
            backend.platform()
        ));
    }
    if !backend.available() {
        return Err(format!(
            "{COMPUTER_UNAVAILABLE_MESSAGE} (no interactive desktop or GDI display is available)"
        ));
    }
    Ok(())
}

pub(super) fn validate_coordinate(label: &str, value: i64, limit: i64) -> Result<i64, String> {
    if value < 0 || value >= limit {
        return Err(format!(
            "computer: {label} {value} is out of bounds for the primary screen (valid: 0..{})",
            limit - 1
        ));
    }
    Ok(value)
}

fn optional_point(
    x: Option<i64>,
    y: Option<i64>,
    width: i64,
    height: i64,
    action: &str,
) -> Result<Option<(i64, i64)>, String> {
    if x.is_none() && y.is_none() {
        return Ok(None);
    }
    let (Some(x), Some(y)) = (x, y) else {
        return Err(format!(
            "computer: {action} requires both x and y, or neither to use the current cursor position"
        ));
    };
    Ok(Some((
        validate_coordinate("x", x, width)?,
        validate_coordinate("y", y, height)?,
    )))
}

pub(super) fn required_point(
    x: Option<i64>,
    y: Option<i64>,
    x_label: &str,
    y_label: &str,
    width: i64,
    height: i64,
    action: &str,
) -> Result<(i64, i64), String> {
    let (Some(x), Some(y)) = (x, y) else {
        return Err(format!(
            "computer: {action} requires {x_label} and {y_label}"
        ));
    };
    Ok((
        validate_coordinate(x_label, x, width)?,
        validate_coordinate(y_label, y, height)?,
    ))
}

pub(super) struct HeldKeysGuard<'a> {
    backend: &'a dyn ComputerBackend,
    pressed: Vec<KeyStroke>,
}

impl Drop for HeldKeysGuard<'_> {
    fn drop(&mut self) {
        for stroke in self.pressed.iter().rev() {
            let _ = self.backend.key(stroke.vk, false, stroke.extended);
        }
    }
}

pub(super) struct ButtonGuard<'a> {
    backend: &'a dyn ComputerBackend,
    button: MouseButton,
}

impl<'a> ButtonGuard<'a> {
    pub(super) fn new(backend: &'a dyn ComputerBackend, button: MouseButton) -> Self {
        ButtonGuard { backend, button }
    }
}

impl Drop for ButtonGuard<'_> {
    fn drop(&mut self) {
        let _ = self.backend.button(self.button, false);
    }
}

pub(super) fn press_held_keys<'a>(
    backend: &'a dyn ComputerBackend,
    keys: &[String],
) -> Result<HeldKeysGuard<'a>, String> {
    let mut guard = HeldKeysGuard {
        backend,
        pressed: Vec::new(),
    };
    for key in keys {
        let parsed = parse_key_combo(key)?;
        for modifier in parsed.modifiers {
            backend.key(modifier.vk, true, modifier.extended)?;
            guard.pressed.push(modifier);
        }
        if let Some(main) = parsed.key {
            backend.key(main.vk, true, main.extended)?;
            guard.pressed.push(main);
        }
    }
    Ok(guard)
}

fn send_combo(backend: &dyn ComputerBackend, parsed: &ParsedKeyCombo) -> Result<(), String> {
    let mut guard = HeldKeysGuard {
        backend,
        pressed: Vec::new(),
    };
    for modifier in &parsed.modifiers {
        backend.key(modifier.vk, true, modifier.extended)?;
        guard.pressed.push(*modifier);
    }
    if let Some(key) = parsed.key {
        backend.key(key.vk, true, key.extended)?;
        backend.key(key.vk, false, key.extended)?;
    }
    Ok(())
}

pub async fn save_screenshot(data_dir: &Path, png: &[u8]) -> Result<PathBuf, String> {
    let dir = data_dir.join("scratch").join("screenshots");
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|error| error.to_string())?;
    let mut millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_millis();
    let path = loop {
        let candidate = dir.join(format!("shot-{millis}.png"));
        if !candidate.exists() {
            break candidate;
        }
        millis += 1;
    };
    tokio::fs::write(&path, png)
        .await
        .map_err(|error| error.to_string())?;
    Ok(path)
}

async fn run_click(backend: &dyn ComputerBackend, action: &ClickAction) -> Result<Value, String> {
    let (width, height) = backend.screen_size()?;
    let point = optional_point(
        action.x,
        action.y,
        i64::from(width),
        i64::from(height),
        action.action_type(),
    )?;
    let button = action.button.unwrap_or(MouseButton::Left);
    let _held = press_held_keys(backend, action.keys.as_deref().unwrap_or(&[]))?;
    let count = if action.double { 2 } else { 1 };
    if let Some((x, y)) = point {
        backend.move_to(x as i32, y as i32)?;
    }
    let resolved = match point {
        Some(point) => point,
        None => {
            let (x, y) = backend.cursor_position()?;
            (i64::from(x), i64::from(y))
        }
    };
    for index in 0..count {
        backend.button(button, true)?;
        backend.button(button, false)?;
        if index + 1 < count {
            tokio::time::sleep(Duration::from_millis(DOUBLE_CLICK_GAP_MS)).await;
        }
    }
    let mut out = Map::new();
    out.insert("type".to_owned(), json!(action.action_type()));
    out.insert("x".to_owned(), json!(resolved.0));
    out.insert("y".to_owned(), json!(resolved.1));
    out.insert("button".to_owned(), json!(button.as_str()));
    if count > 1 {
        out.insert("count".to_owned(), json!(count));
    }
    if let Some(keys) = &action.keys {
        out.insert("keys".to_owned(), json!(keys));
    }
    Ok(Value::Object(out))
}

fn run_scroll(backend: &dyn ComputerBackend, action: &ScrollAction) -> Result<Value, String> {
    let raw_y = action
        .delta_y
        .or(action.dy)
        .or(action.scroll_y)
        .ok_or_else(|| "computer: scroll requires deltaY (or scroll_y)".to_owned())?;
    let raw_x = action.delta_x.or(action.scroll_x).unwrap_or(0);
    let delta_y = clamp_scroll_notches(raw_y);
    let delta_x = clamp_scroll_notches(raw_x);
    let (width, height) = backend.screen_size()?;
    let point = optional_point(
        action.x,
        action.y,
        i64::from(width),
        i64::from(height),
        "scroll",
    )?;
    if let Some((x, y)) = point {
        backend.move_to(x as i32, y as i32)?;
    }
    if delta_x != 0 || delta_y != 0 {
        backend.wheel(delta_x as i32, delta_y as i32)?;
    }
    let mut out = Map::new();
    out.insert("type".to_owned(), json!("scroll"));
    out.insert("deltaX".to_owned(), json!(delta_x));
    out.insert("deltaY".to_owned(), json!(delta_y));
    out.insert("maxNotches".to_owned(), json!(MAX_SCROLL_NOTCHES));
    if let Some((x, y)) = point {
        out.insert("x".to_owned(), json!(x));
        out.insert("y".to_owned(), json!(y));
    }
    Ok(Value::Object(out))
}

pub async fn run_action(action: &Action, backend: &dyn ComputerBackend) -> Result<Value, String> {
    match action {
        Action::Click(click) => run_click(backend, click).await,
        Action::Drag(drag) => run_drag(backend, drag).await,
        Action::Move { x, y } => {
            let (width, height) = backend.screen_size()?;
            let (x, y) = required_point(
                Some(*x),
                Some(*y),
                "x",
                "y",
                i64::from(width),
                i64::from(height),
                "move",
            )?;
            backend.move_to(x as i32, y as i32)?;
            Ok(json!({"type": "move", "x": x, "y": y}))
        }
        Action::Scroll(scroll) => run_scroll(backend, scroll),
        Action::Keypress { keys, combo } => {
            let combo = combo
                .clone()
                .or_else(|| keys.as_ref().map(|keys| keys.join("+")))
                .unwrap_or_default();
            if combo.trim().is_empty() {
                return Err("computer: keypress requires keys or combo".to_owned());
            }
            let parsed = parse_key_combo(&combo)?;
            send_combo(backend, &parsed)?;
            let mut out = Map::new();
            out.insert("type".to_owned(), json!("keypress"));
            if let Some(keys) = keys {
                out.insert("keys".to_owned(), json!(keys));
            } else {
                out.insert("combo".to_owned(), json!(combo));
            }
            Ok(Value::Object(out))
        }
        Action::Type { text } => {
            let chars = type_text(backend, text, None).await?;
            Ok(json!({"type": "type", "chars": chars}))
        }
        Action::Wait { ms } => {
            let ms = ms.unwrap_or(DEFAULT_WAIT_MS);
            if !(0..=MAX_WAIT_MS).contains(&ms) {
                return Err(format!(
                    "computer: wait requires ms as an integer between 0 and {MAX_WAIT_MS}"
                ));
            }
            tokio::time::sleep(Duration::from_millis(ms as u64)).await;
            Ok(json!({"type": "wait", "ms": ms}))
        }
        Action::Screenshot => Ok(json!({"type": "screenshot"})),
    }
}
