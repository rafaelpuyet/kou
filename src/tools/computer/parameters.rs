use serde_json::{Value, json};

use super::schema::{MAX_ACTIONS, MAX_TYPE_CHARS, MAX_WAIT_MS};

const MAX_SAFE: i64 = 9_007_199_254_740_991;

fn int(description: &str) -> Value {
    json!({
        "type": "integer",
        "minimum": -MAX_SAFE,
        "maximum": MAX_SAFE,
        "description": description
    })
}

fn keys_schema(description: &str) -> Value {
    json!({
        "type": "array",
        "minItems": 1,
        "maxItems": 6,
        "items": {"type": "string", "minLength": 1, "maxLength": 40},
        "description": description
    })
}

fn button_schema() -> Value {
    json!({
        "type": "string",
        "enum": ["left", "right", "middle"],
        "description": "Mouse button (default left)"
    })
}

fn click_schema(kind: &str) -> Value {
    json!({
        "type": "object",
        "properties": {
            "type": {"type": "string", "const": kind},
            "x": int("X pixel coordinate of the last screenshot (origin top-left)"),
            "y": int("Y pixel coordinate of the last screenshot (origin top-left)"),
            "button": button_schema(),
            "keys": keys_schema("Key names held during the action, e.g. [\"CTRL\"] or [\"SHIFT\"]")
        },
        "required": ["type"]
    })
}

fn point_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "x": {"type": "integer", "minimum": -MAX_SAFE, "maximum": MAX_SAFE},
            "y": {"type": "integer", "minimum": -MAX_SAFE, "maximum": MAX_SAFE}
        },
        "required": ["x", "y"]
    })
}

pub fn parameters_schema() -> Value {
    let actions = json!([
        click_schema("click"),
        click_schema("double_click"),
        {
            "type": "object",
            "properties": {
                "type": {"type": "string", "const": "drag"},
                "path": {
                    "type": "array", "minItems": 2, "maxItems": 200,
                    "items": point_schema(),
                    "description": "Points to drag through, from start to end (OpenAI style)"
                },
                "fromX": int("Start X pixel coordinate when path is omitted"),
                "fromY": int("Start Y pixel coordinate when path is omitted"),
                "toX": int("End X pixel coordinate when path is omitted"),
                "toY": int("End Y pixel coordinate when path is omitted"),
                "button": button_schema(),
                "durationMs": {"type": "integer", "minimum": 0, "maximum": 10000, "description": "Duration in milliseconds (default 200)"}
            },
            "required": ["type"]
        },
        {
            "type": "object",
            "properties": {
                "type": {"type": "string", "const": "move"},
                "x": int("X pixel coordinate of the last screenshot (origin top-left)"),
                "y": int("Y pixel coordinate of the last screenshot (origin top-left)")
            },
            "required": ["type", "x", "y"]
        },
        {
            "type": "object",
            "properties": {
                "type": {"type": "string", "const": "scroll"},
                "x": int("X pixel coordinate to scroll at (default: cursor position)"),
                "y": int("Y pixel coordinate to scroll at (default: cursor position)"),
                "deltaY": int("Vertical wheel notches, positive scrolls up and negative down (clamped to ±20)"),
                "dy": int("Alias for deltaY"),
                "scroll_y": int("Alias for deltaY"),
                "deltaX": int("Horizontal wheel notches, positive scrolls right and negative left (clamped to ±20)"),
                "scroll_x": int("Alias for deltaX")
            },
            "required": ["type"]
        },
        {
            "type": "object",
            "properties": {
                "type": {"type": "string", "const": "keypress"},
                "keys": keys_schema("Keys pressed together, e.g. [\"CTRL\", \"C\"] or [\"ENTER\"]"),
                "combo": {
                    "type": "string", "minLength": 1, "maxLength": 100,
                    "description": "Single combo such as ctrl+c, ctrl+shift+s, alt+f4, enter, tab, esc, f5, win, arrows"
                }
            },
            "required": ["type"]
        },
        {
            "type": "object",
            "properties": {
                "type": {"type": "string", "const": "type"},
                "text": {"type": "string", "minLength": 1, "maxLength": MAX_TYPE_CHARS, "description": "Unicode text to type into the focused control"}
            },
            "required": ["type", "text"]
        },
        {
            "type": "object",
            "properties": {
                "type": {"type": "string", "const": "wait"},
                "ms": {"type": "integer", "minimum": 0, "maximum": MAX_WAIT_MS, "description": "Milliseconds to wait (default 1000, max 10000)"}
            },
            "required": ["type"]
        },
        {
            "type": "object",
            "properties": {"type": {"type": "string", "const": "screenshot"}},
            "required": ["type"]
        }
    ]);
    json!({
        "type": "object",
        "properties": {
            "actions": {
                "type": "array",
                "minItems": 1,
                "maxItems": MAX_ACTIONS,
                "items": {"oneOf": actions},
                "description": "Actions to run in order; a screenshot is captured after the last one"
            }
        },
        "required": ["actions"]
    })
}
