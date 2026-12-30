use serde_json::{Map, Value, json};

use super::schema::Action;

pub fn audit_args(actions: &[Action]) -> Value {
    let summarized: Vec<Value> = actions
        .iter()
        .map(|action| match action {
            Action::Type { text } => json!({"type": "type", "chars": text.chars().count()}),
            Action::Drag(drag) => {
                let mut out = Map::new();
                out.insert("type".to_owned(), json!("drag"));
                if let Some(path) = &drag.path {
                    out.insert("points".to_owned(), json!(path.len()));
                } else {
                    out.insert("fromX".to_owned(), json!(drag.from_x));
                    out.insert("fromY".to_owned(), json!(drag.from_y));
                    out.insert("toX".to_owned(), json!(drag.to_x));
                    out.insert("toY".to_owned(), json!(drag.to_y));
                }
                if let Some(button) = drag.button {
                    out.insert("button".to_owned(), json!(button.as_str()));
                }
                if let Some(duration) = drag.duration_ms {
                    out.insert("durationMs".to_owned(), json!(duration));
                }
                Value::Object(out)
            }
            Action::Click(click) => {
                let mut out = Map::new();
                out.insert("type".to_owned(), json!(click.action_type()));
                if let Some(x) = click.x {
                    out.insert("x".to_owned(), json!(x));
                }
                if let Some(y) = click.y {
                    out.insert("y".to_owned(), json!(y));
                }
                if let Some(button) = click.button {
                    out.insert("button".to_owned(), json!(button.as_str()));
                }
                if let Some(keys) = &click.keys {
                    out.insert("keys".to_owned(), json!(keys));
                }
                Value::Object(out)
            }
            Action::Move { x, y } => json!({"type": "move", "x": x, "y": y}),
            Action::Scroll(scroll) => {
                let mut out = Map::new();
                out.insert("type".to_owned(), json!("scroll"));
                if let Some(x) = scroll.x {
                    out.insert("x".to_owned(), json!(x));
                }
                if let Some(y) = scroll.y {
                    out.insert("y".to_owned(), json!(y));
                }
                if let Some(value) = scroll.delta_x {
                    out.insert("deltaX".to_owned(), json!(value));
                }
                if let Some(value) = scroll.delta_y {
                    out.insert("deltaY".to_owned(), json!(value));
                }
                if let Some(value) = scroll.dy {
                    out.insert("dy".to_owned(), json!(value));
                }
                if let Some(value) = scroll.scroll_x {
                    out.insert("scroll_x".to_owned(), json!(value));
                }
                if let Some(value) = scroll.scroll_y {
                    out.insert("scroll_y".to_owned(), json!(value));
                }
                Value::Object(out)
            }
            Action::Keypress { keys, combo } => {
                let mut out = Map::new();
                out.insert("type".to_owned(), json!("keypress"));
                if let Some(keys) = keys {
                    out.insert("keys".to_owned(), json!(keys));
                }
                if let Some(combo) = combo {
                    out.insert("combo".to_owned(), json!(combo));
                }
                Value::Object(out)
            }
            Action::Wait { ms } => {
                let mut out = Map::new();
                out.insert("type".to_owned(), json!("wait"));
                if let Some(ms) = ms {
                    out.insert("ms".to_owned(), json!(ms));
                }
                Value::Object(out)
            }
            Action::Screenshot => json!({"type": "screenshot"}),
        })
        .collect();
    json!({"actions": summarized})
}
