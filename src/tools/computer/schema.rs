use serde_json::{Map, Value};

pub const MAX_TYPE_CHARS: usize = 5000;
pub const MAX_WAIT_MS: i64 = 10_000;
pub const DEFAULT_WAIT_MS: i64 = 1000;
pub const MAX_ACTIONS: usize = 20;
pub const DEFAULT_DRAG_MS: i64 = 200;
pub const DRAG_STEP_MS: f64 = 16.0;
pub const DOUBLE_CLICK_GAP_MS: u64 = 80;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MouseButton {
    Left,
    Right,
    Middle,
}

impl MouseButton {
    pub fn as_str(self) -> &'static str {
        match self {
            MouseButton::Left => "left",
            MouseButton::Right => "right",
            MouseButton::Middle => "middle",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Point {
    pub x: i64,
    pub y: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ClickAction {
    pub double: bool,
    pub x: Option<i64>,
    pub y: Option<i64>,
    pub button: Option<MouseButton>,
    pub keys: Option<Vec<String>>,
}

impl ClickAction {
    pub fn action_type(&self) -> &'static str {
        if self.double { "double_click" } else { "click" }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct DragAction {
    pub path: Option<Vec<Point>>,
    pub from_x: Option<i64>,
    pub from_y: Option<i64>,
    pub to_x: Option<i64>,
    pub to_y: Option<i64>,
    pub button: Option<MouseButton>,
    pub duration_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ScrollAction {
    pub x: Option<i64>,
    pub y: Option<i64>,
    pub delta_y: Option<i64>,
    pub dy: Option<i64>,
    pub scroll_y: Option<i64>,
    pub delta_x: Option<i64>,
    pub scroll_x: Option<i64>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Action {
    Click(ClickAction),
    Drag(DragAction),
    Move {
        x: i64,
        y: i64,
    },
    Scroll(ScrollAction),
    Keypress {
        keys: Option<Vec<String>>,
        combo: Option<String>,
    },
    Type {
        text: String,
    },
    Wait {
        ms: Option<i64>,
    },
    Screenshot,
}

impl Action {
    pub fn kind(&self) -> &'static str {
        match self {
            Action::Click(click) => click.action_type(),
            Action::Drag(_) => "drag",
            Action::Move { .. } => "move",
            Action::Scroll(_) => "scroll",
            Action::Keypress { .. } => "keypress",
            Action::Type { .. } => "type",
            Action::Wait { .. } => "wait",
            Action::Screenshot => "screenshot",
        }
    }
}

fn object(value: &Value) -> Result<&Map<String, Value>, String> {
    value
        .as_object()
        .ok_or_else(|| "computer: each action must be an object".to_owned())
}

fn opt_int(map: &Map<String, Value>, key: &str, error: &str) -> Result<Option<i64>, String> {
    match map.get(key) {
        None => Ok(None),
        Some(Value::Number(number)) => number.as_i64().map(Some).ok_or_else(|| error.to_owned()),
        Some(_) => Err(error.to_owned()),
    }
}

fn required_int(map: &Map<String, Value>, key: &str, error: &str) -> Result<i64, String> {
    opt_int(map, key, error)?.ok_or_else(|| error.to_owned())
}

fn pixel_int(map: &Map<String, Value>, key: &str) -> Result<Option<i64>, String> {
    opt_int(
        map,
        key,
        &format!("computer: {key} must be an integer pixel coordinate"),
    )
}

fn parse_button(map: &Map<String, Value>) -> Result<Option<MouseButton>, String> {
    match map.get("button") {
        None => Ok(None),
        Some(Value::String(value)) => match value.as_str() {
            "left" => Ok(Some(MouseButton::Left)),
            "right" => Ok(Some(MouseButton::Right)),
            "middle" => Ok(Some(MouseButton::Middle)),
            _ => Err("computer: button must be left, right or middle".to_owned()),
        },
        Some(_) => Err("computer: button must be left, right or middle".to_owned()),
    }
}

fn parse_keys(map: &Map<String, Value>) -> Result<Option<Vec<String>>, String> {
    let Some(value) = map.get("keys") else {
        return Ok(None);
    };
    let Some(items) = value.as_array() else {
        return Err("computer: keys must be an array of 1 to 6 key names".to_owned());
    };
    if items.is_empty() || items.len() > 6 {
        return Err("computer: keys must be an array of 1 to 6 key names".to_owned());
    }
    let mut keys = Vec::with_capacity(items.len());
    for item in items {
        let Some(text) = item.as_str() else {
            return Err(
                "computer: each key must be a string between 1 and 40 characters".to_owned(),
            );
        };
        let count = text.chars().count();
        if count == 0 || count > 40 {
            return Err(
                "computer: each key must be a string between 1 and 40 characters".to_owned(),
            );
        }
        keys.push(text.to_owned());
    }
    Ok(Some(keys))
}

fn parse_click(map: &Map<String, Value>, double: bool) -> Result<ClickAction, String> {
    Ok(ClickAction {
        double,
        x: pixel_int(map, "x")?,
        y: pixel_int(map, "y")?,
        button: parse_button(map)?,
        keys: parse_keys(map)?,
    })
}

fn parse_point(value: &Value, label: &str) -> Result<Point, String> {
    let Some(map) = value.as_object() else {
        return Err(format!("computer: {label} must be an object with x and y"));
    };
    let x = required_int(
        map,
        "x",
        &format!("computer: {label}.x must be an integer pixel coordinate"),
    )?;
    let y = required_int(
        map,
        "y",
        &format!("computer: {label}.y must be an integer pixel coordinate"),
    )?;
    Ok(Point { x, y })
}

fn parse_drag(map: &Map<String, Value>) -> Result<DragAction, String> {
    let path = match map.get("path") {
        None => None,
        Some(Value::Array(items)) => {
            if items.len() < 2 || items.len() > 200 {
                return Err("computer: drag path must contain between 2 and 200 points".to_owned());
            }
            let mut points = Vec::with_capacity(items.len());
            for (index, item) in items.iter().enumerate() {
                points.push(parse_point(item, &format!("path[{index}]"))?);
            }
            Some(points)
        }
        Some(_) => return Err("computer: drag path must be an array of points".to_owned()),
    };
    let duration_ms = opt_int(
        map,
        "durationMs",
        "computer: drag durationMs must be an integer between 0 and 10000",
    )?;
    if duration_ms.is_some_and(|value| !(0..=10_000).contains(&value)) {
        return Err("computer: drag durationMs must be an integer between 0 and 10000".to_owned());
    }
    Ok(DragAction {
        path,
        from_x: pixel_int(map, "fromX")?,
        from_y: pixel_int(map, "fromY")?,
        to_x: pixel_int(map, "toX")?,
        to_y: pixel_int(map, "toY")?,
        button: parse_button(map)?,
        duration_ms,
    })
}

fn parse_scroll(map: &Map<String, Value>) -> Result<ScrollAction, String> {
    let delta_y = opt_int(
        map,
        "deltaY",
        "computer: deltaY must be an integer number of wheel notches",
    )?;
    let dy = opt_int(
        map,
        "dy",
        "computer: deltaY must be an integer number of wheel notches",
    )?;
    let scroll_y = opt_int(
        map,
        "scroll_y",
        "computer: deltaY must be an integer number of wheel notches",
    )?;
    let delta_x = opt_int(
        map,
        "deltaX",
        "computer: deltaX must be an integer number of wheel notches",
    )?;
    let scroll_x = opt_int(
        map,
        "scroll_x",
        "computer: deltaX must be an integer number of wheel notches",
    )?;
    Ok(ScrollAction {
        x: pixel_int(map, "x")?,
        y: pixel_int(map, "y")?,
        delta_y,
        dy,
        scroll_y,
        delta_x,
        scroll_x,
    })
}

fn parse_keypress(map: &Map<String, Value>) -> Result<Action, String> {
    let keys = parse_keys(map)?;
    let combo = match map.get("combo") {
        None => None,
        Some(Value::String(value)) => {
            let count = value.chars().count();
            if count == 0 || count > 100 {
                return Err("computer: combo must be between 1 and 100 characters".to_owned());
            }
            Some(value.clone())
        }
        Some(_) => return Err("computer: combo must be a string".to_owned()),
    };
    Ok(Action::Keypress { keys, combo })
}

fn parse_action(value: &Value) -> Result<Action, String> {
    let map = object(value)?;
    let kind = map
        .get("type")
        .and_then(Value::as_str)
        .ok_or_else(|| "computer: each action requires a type".to_owned())?;
    match kind {
        "click" => Ok(Action::Click(parse_click(map, false)?)),
        "double_click" => Ok(Action::Click(parse_click(map, true)?)),
        "drag" => Ok(Action::Drag(parse_drag(map)?)),
        "move" => Ok(Action::Move {
            x: required_int(map, "x", "computer: move requires x and y")?,
            y: required_int(map, "y", "computer: move requires x and y")?,
        }),
        "scroll" => Ok(Action::Scroll(parse_scroll(map)?)),
        "keypress" => parse_keypress(map),
        "type" => {
            let Some(Value::String(text)) = map.get("text") else {
                return Err("computer: type requires text".to_owned());
            };
            let count = text.chars().count();
            if count == 0 || count > MAX_TYPE_CHARS {
                return Err(format!(
                    "computer: text must be between 1 and {MAX_TYPE_CHARS} characters"
                ));
            }
            Ok(Action::Type { text: text.clone() })
        }
        "wait" => {
            let ms = opt_int(
                map,
                "ms",
                &format!("computer: wait requires ms as an integer between 0 and {MAX_WAIT_MS}"),
            )?;
            if ms.is_some_and(|value| !(0..=MAX_WAIT_MS).contains(&value)) {
                return Err(format!(
                    "computer: wait requires ms as an integer between 0 and {MAX_WAIT_MS}"
                ));
            }
            Ok(Action::Wait { ms })
        }
        "screenshot" => Ok(Action::Screenshot),
        other => Err(format!("computer: unknown action \"{other}\"")),
    }
}

pub fn parse_input(args: &Value) -> Result<Vec<Action>, String> {
    let actions = args
        .get("actions")
        .and_then(Value::as_array)
        .ok_or_else(|| "computer: actions must be an array of 1 to 20 actions".to_owned())?;
    if actions.is_empty() || actions.len() > MAX_ACTIONS {
        return Err("computer: actions must be an array of 1 to 20 actions".to_owned());
    }
    actions.iter().map(parse_action).collect()
}
