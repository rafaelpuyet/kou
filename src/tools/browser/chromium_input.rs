use chromiumoxide::cdp::browser_protocol::input::{
    DispatchKeyEventParams, DispatchKeyEventType, DispatchMouseEventParams, DispatchMouseEventType,
    MouseButton,
};
use chromiumoxide::keys::get_key_definition;

use super::backend::DriverResult;

pub(crate) fn json_string(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_owned())
}

pub(crate) fn mouse_params(
    kind: DispatchMouseEventType,
    x: f64,
    y: f64,
    button: Option<MouseButton>,
    buttons: Option<i64>,
    click_count: Option<i64>,
) -> DriverResult<DispatchMouseEventParams> {
    let mut builder = DispatchMouseEventParams::builder().r#type(kind).x(x).y(y);
    if let Some(button) = button {
        builder = builder.button(button);
    }
    if let Some(buttons) = buttons {
        builder = builder.buttons(buttons);
    }
    if let Some(click_count) = click_count {
        builder = builder.click_count(click_count);
    }
    builder.build()
}

pub(crate) fn key_definition(key: &str) -> (String, String, i64, Option<String>) {
    if let Some(definition) = get_key_definition(key) {
        let text = definition
            .text
            .map(str::to_owned)
            .or_else(|| (definition.key.chars().count() == 1).then(|| definition.key.to_owned()));
        return (
            definition.key.to_owned(),
            definition.code.to_owned(),
            definition.key_code,
            text,
        );
    }
    if key.chars().count() == 1 {
        let ch = key.chars().next().unwrap_or(' ');
        let upper = ch.to_ascii_uppercase();
        let code = if ch.is_ascii_alphabetic() {
            format!("Key{upper}")
        } else if ch.is_ascii_digit() {
            format!("Digit{ch}")
        } else {
            String::new()
        };
        let vk = upper as i64;
        return (key.to_owned(), code, vk, Some(key.to_owned()));
    }
    (key.to_owned(), String::new(), 0, None)
}

pub(crate) fn key_event_params(
    kind: DispatchKeyEventType,
    key: &str,
    code: &str,
    vk: i64,
    modifiers: i64,
    text: Option<String>,
) -> DriverResult<DispatchKeyEventParams> {
    let mut builder = DispatchKeyEventParams::builder()
        .r#type(kind)
        .key(key)
        .code(code)
        .windows_virtual_key_code(vk)
        .native_virtual_key_code(vk)
        .modifiers(modifiers);
    if let Some(text) = text {
        builder = builder.text(text.clone()).unmodified_text(text);
    }
    builder.build()
}
