//! What is specific to the OpenCode gateway services: their model filter and user agent.
use serde_json::Value;

pub fn zen_user_agent() -> String {
    format!("kou/{}", env!("CARGO_PKG_VERSION"))
}

/// `None` when the address is not this gateway; `Some("go")` for its own path, else `"zen"`.
pub fn opencode_service(base_url: &str) -> Option<&'static str> {
    crate::connectors::opencode_service(base_url)
}

/// Whether the service publishes a model at no price; the name does not decide it.
pub fn is_free_model(base_url: &str, model: &Value) -> bool {
    if opencode_service(base_url) != Some("zen") {
        return false;
    }
    let price = |side: Option<&Value>| {
        side.and_then(|value| value.get("price"))
            .and_then(Value::as_f64)
    };
    let text = model.get("cost").and_then(|cost| cost.get("text"));
    price(text.and_then(|text| text.get("input"))) == Some(0.0)
        && price(text.and_then(|text| text.get("output"))) == Some(0.0)
}

/// Rows of a published model list that can be used from here.
pub fn served_models(base_url: &str, rows: &[Value]) -> Vec<Value> {
    crate::connectors::served_models(base_url, rows)
}

/// Rows a provider publishes as decision models for the `systemone` endpoint.
pub fn decision_rows(rows: &[Value]) -> Vec<Value> {
    crate::connectors::decision_rows(rows)
}

pub fn model_ids(rows: &[Value]) -> Vec<String> {
    crate::connectors::model_ids(rows)
}
