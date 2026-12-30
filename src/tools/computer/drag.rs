use serde_json::Map;
use serde_json::{Value, json};

use super::actions::{ButtonGuard, required_point, validate_coordinate};
use super::backend::ComputerBackend;
use super::schema::{DEFAULT_DRAG_MS, DRAG_STEP_MS, DragAction, MouseButton, Point};
use std::time::Duration;

fn point_along(points: &[Point], t: f64) -> Point {
    if points.len() == 1 {
        return points[0];
    }
    let mut lengths = Vec::with_capacity(points.len() - 1);
    let mut total = 0.0f64;
    for pair in points.windows(2) {
        let length = (f64::from((pair[1].x - pair[0].x) as i32).powi(2)
            + f64::from((pair[1].y - pair[0].y) as i32).powi(2))
        .sqrt();
        lengths.push(length);
        total += length;
    }
    let last = points[points.len() - 1];
    if total == 0.0 {
        return last;
    }
    let mut remaining = t.clamp(0.0, 1.0) * total;
    for (index, length) in lengths.iter().enumerate() {
        if remaining <= *length || index == lengths.len() - 1 {
            let a = points[index];
            let b = points[index + 1];
            let ratio = if *length == 0.0 {
                0.0
            } else {
                (remaining / length).min(1.0)
            };
            return Point {
                x: (a.x as f64 + f64::from((b.x - a.x) as i32) * ratio).round() as i64,
                y: (a.y as f64 + f64::from((b.y - a.y) as i32) * ratio).round() as i64,
            };
        }
        remaining -= length;
    }
    last
}

pub(super) async fn run_drag(
    backend: &dyn ComputerBackend,
    action: &DragAction,
) -> Result<Value, String> {
    let (width, height) = backend.screen_size()?;
    let width = i64::from(width);
    let height = i64::from(height);
    let points: Vec<Point> = if let Some(path) = &action.path {
        let mut checked = Vec::with_capacity(path.len());
        for (index, point) in path.iter().enumerate() {
            checked.push(Point {
                x: validate_coordinate(&format!("path[{index}].x"), point.x, width)?,
                y: validate_coordinate(&format!("path[{index}].y"), point.y, height)?,
            });
        }
        checked
    } else {
        let from = required_point(
            action.from_x,
            action.from_y,
            "fromX",
            "fromY",
            width,
            height,
            "drag",
        )?;
        let to = required_point(
            action.to_x,
            action.to_y,
            "toX",
            "toY",
            width,
            height,
            "drag",
        )?;
        vec![
            Point {
                x: from.0,
                y: from.1,
            },
            Point { x: to.0, y: to.1 },
        ]
    };
    let button = action.button.unwrap_or(MouseButton::Left);
    let duration_ms = action.duration_ms.unwrap_or(DEFAULT_DRAG_MS);
    if !(0..=10_000).contains(&duration_ms) {
        return Err("computer: drag durationMs must be an integer between 0 and 10000".to_owned());
    }
    let from = points[0];
    let to = points[points.len() - 1];
    backend.move_to(from.x as i32, from.y as i32)?;
    backend.button(button, true)?;
    let _released = ButtonGuard::new(backend, button);
    let result: Result<Value, String> = async {
        if duration_ms == 0 {
            for point in &points[1..] {
                backend.move_to(point.x as i32, point.y as i32)?;
            }
        } else {
            let steps = ((duration_ms as f64) / DRAG_STEP_MS).round().max(1.0) as i64;
            let step_delay = Duration::from_secs_f64((duration_ms as f64 / steps as f64) / 1000.0);
            for index in 1..=steps {
                let position = point_along(&points, index as f64 / steps as f64);
                backend.move_to(position.x as i32, position.y as i32)?;
                if index < steps {
                    tokio::time::sleep(step_delay).await;
                }
            }
        }
        let mut out = Map::new();
        out.insert("type".to_owned(), json!("drag"));
        out.insert("fromX".to_owned(), json!(from.x));
        out.insert("fromY".to_owned(), json!(from.y));
        out.insert("toX".to_owned(), json!(to.x));
        out.insert("toY".to_owned(), json!(to.y));
        out.insert("button".to_owned(), json!(button.as_str()));
        out.insert("durationMs".to_owned(), json!(duration_ms));
        if action.path.is_some() {
            out.insert("points".to_owned(), json!(points.len()));
        }
        Ok(Value::Object(out))
    }
    .await;
    result
}
