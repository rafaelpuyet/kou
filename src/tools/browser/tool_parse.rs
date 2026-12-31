//! Validation and parsing of rowser tool arguments.
use serde_json::Value;

use super::handoff::{HANDOFF_MAX_WORDS, handoff_word_count};
use super::search::EngineId;
use super::tool_schema::{BrowserAction, ParsedInput, TabsOp};
use super::types::{ActStep, ActVerb, Coords, DialogAction, MAX_ACT_STEPS, MAX_REFS};

fn string_arg(args: &Value, key: &str) -> Result<Option<String>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(format!("{key} must be a string")),
    }
}

fn bool_arg(args: &Value, key: &str, default: bool) -> Result<bool, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(Value::Bool(value)) => Ok(*value),
        Some(_) => Err(format!("{key} must be a boolean")),
    }
}

fn int_arg(
    args: &Value,
    key: &str,
    min: Option<i64>,
    max: Option<i64>,
) -> Result<Option<i64>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(number)) => {
            let Some(value) = number.as_i64() else {
                return Err(format!("{key} must be an integer"));
            };
            if number.as_f64() != Some(value as f64) {
                return Err(format!("{key} must be an integer"));
            }
            if min.map(|min| value < min).unwrap_or(false)
                || max.map(|max| value > max).unwrap_or(false)
            {
                return Err(format!("{key} is out of range"));
            }
            Ok(Some(value))
        }
        Some(_) => Err(format!("{key} must be an integer")),
    }
}

fn number_arg(args: &Value, key: &str) -> Result<Option<f64>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(number)) => number
            .as_f64()
            .map(Some)
            .ok_or_else(|| format!("{key} must be a number")),
        Some(_) => Err(format!("{key} must be a number")),
    }
}

fn coords_arg(args: &Value, key: &str) -> Result<Option<Coords>, String> {
    let Some(value) = args.get(key) else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    let Some(object) = value.as_object() else {
        return Err(format!("{key} must be an object"));
    };
    let x = number_arg(&Value::Object(object.clone()), "x")?
        .ok_or_else(|| format!("{key}.x is required"))?;
    let y = number_arg(&Value::Object(object.clone()), "y")?
        .ok_or_else(|| format!("{key}.y is required"))?;
    Ok(Some(Coords { x, y }))
}

fn valid_url(value: &str) -> bool {
    url::Url::parse(value).is_ok()
}

fn parse_step(value: &Value) -> Result<ActStep, String> {
    let Some(object) = value.as_object() else {
        return Err("steps must contain objects".to_owned());
    };
    let args = Value::Object(object.clone());
    let verb_text = string_arg(&args, "do")?.ok_or_else(|| "step do is required".to_owned())?;
    let verb =
        ActVerb::parse(&verb_text).ok_or_else(|| format!("invalid act verb: {verb_text}"))?;
    let dialog = match string_arg(&args, "dialog")? {
        None => None,
        Some(value) => Some(
            DialogAction::parse(&value).ok_or_else(|| format!("invalid dialog mode: {value}"))?,
        ),
    };
    Ok(ActStep {
        verb,
        ref_id: string_arg(&args, "ref")?,
        selector: string_arg(&args, "selector")?,
        value: string_arg(&args, "value")?,
        at: coords_arg(&args, "at")?,
        amount: int_arg(&args, "amount", None, None)?,
        dialog,
        dialog_text: string_arg(&args, "dialogText")?,
    })
}

pub fn parse_input(args: &Value) -> Result<ParsedInput, String> {
    if !args.is_object() {
        return Err("browser arguments must be an object".to_owned());
    }
    let action_text = string_arg(args, "action")?.ok_or_else(|| "action is required".to_owned())?;
    let action = BrowserAction::parse(&action_text)
        .ok_or_else(|| format!("invalid action: {action_text}"))?;
    let url = string_arg(args, "url")?;
    if let Some(url) = &url
        && !valid_url(url)
    {
        return Err("url must be a valid URL".to_owned());
    }
    let urls = match args.get("urls") {
        None | Some(Value::Null) => None,
        Some(Value::Array(items)) => {
            if items.len() < 2 || items.len() > 6 {
                return Err("urls must have 2 to 6 entries".to_owned());
            }
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let Some(text) = item.as_str() else {
                    return Err("urls must be an array of strings".to_owned());
                };
                if !valid_url(text) {
                    return Err("url must be a valid URL".to_owned());
                }
                out.push(text.to_owned());
            }
            Some(out)
        }
        Some(_) => return Err("urls must be an array".to_owned()),
    };
    let query = string_arg(args, "query")?;
    if let Some(query) = &query {
        let count = query.chars().count();
        if count == 0 || count > 300 {
            return Err("query must have 1 to 300 characters".to_owned());
        }
    }
    let count = int_arg(args, "count", Some(1), Some(10))?.unwrap_or(5) as usize;
    let engine = match string_arg(args, "engine")? {
        None => None,
        Some(value) => {
            Some(EngineId::parse(&value).ok_or_else(|| format!("invalid search engine: {value}"))?)
        }
    };
    let new_tab = bool_arg(args, "newTab", false)?;
    let question = string_arg(args, "question")?;
    let message = string_arg(args, "message")?;
    if let Some(message) = &message {
        let chars = message.chars().count();
        if chars == 0 || chars > 500 {
            return Err("message must have 1 to 500 characters".to_owned());
        }
        if handoff_word_count(message) > HANDOFF_MAX_WORDS {
            return Err(format!(
                "message must be {HANDOFF_MAX_WORDS} words or fewer"
            ));
        }
    }
    let what = string_arg(args, "what")?;
    let limit = int_arg(args, "limit", Some(1), Some(MAX_REFS as i64))?.unwrap_or(40) as usize;
    let op = match string_arg(args, "op")? {
        None => TabsOp::List,
        Some(value) => TabsOp::parse(&value).ok_or_else(|| format!("invalid tabs op: {value}"))?,
    };
    let tab = string_arg(args, "tab")?;
    let verb = match string_arg(args, "do")? {
        None => None,
        Some(value) => {
            Some(ActVerb::parse(&value).ok_or_else(|| format!("invalid act verb: {value}"))?)
        }
    };
    let steps = match args.get("steps") {
        None | Some(Value::Null) => None,
        Some(Value::Array(items)) => {
            if items.is_empty() || items.len() > MAX_ACT_STEPS {
                return Err(format!("steps must have 1 to {MAX_ACT_STEPS} entries"));
            }
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                out.push(parse_step(item)?);
            }
            Some(out)
        }
        Some(_) => return Err("steps must be an array".to_owned()),
    };
    let on_error = match string_arg(args, "onError")? {
        None => "stop".to_owned(),
        Some(value) if value == "stop" || value == "continue" => value,
        Some(value) => return Err(format!("invalid onError: {value}")),
    };
    let ref_id = string_arg(args, "ref")?;
    let selector = string_arg(args, "selector")?;
    let value = string_arg(args, "value")?;
    let at = coords_arg(args, "at")?;
    let amount = int_arg(args, "amount", None, None)?;
    let path = string_arg(args, "path")?;
    let dialog = match string_arg(args, "dialog")? {
        None => None,
        Some(value) => Some(
            DialogAction::parse(&value).ok_or_else(|| format!("invalid dialog mode: {value}"))?,
        ),
    };
    let dialog_text = string_arg(args, "dialogText")?;
    let full_page = bool_arg(args, "fullPage", false)?;
    let js = string_arg(args, "js")?;
    if let Some(js) = &js {
        let chars = js.chars().count();
        if chars == 0 || chars > 4_000 {
            return Err("js must have 1 to 4000 characters".to_owned());
        }
    }
    let max_chars = int_arg(args, "maxChars", Some(1), Some(200_000))?.map(|value| value as usize);
    Ok(ParsedInput {
        action,
        url,
        urls,
        query,
        count,
        engine,
        new_tab,
        question,
        message,
        what,
        limit,
        op,
        tab,
        verb,
        steps,
        on_error,
        ref_id,
        selector,
        value,
        at,
        amount,
        path,
        dialog,
        dialog_text,
        full_page,
        js,
        max_chars,
    })
}
