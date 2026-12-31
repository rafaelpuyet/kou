//! Host administration commands (`devices revoke`, `update`) sent to the local server.
use std::path::Path;

use serde_json::Value;

use super::{CliError, CliOptions, CliOutcome, USAGE, load_settings};
use crate::gateway::devices::host_admin_token_path;

const DEFAULT_PORT: u16 = 8788;
const NO_HOST_TOKEN: &str =
    "The local server is not running (no host admin token). Start kou and try again.";

struct HostResponse {
    status: u16,
    ok: bool,
    body: String,
}

pub(super) fn revoke(
    cwd: &Path,
    raw_id: Option<&str>,
    options: &CliOptions,
) -> Result<CliOutcome, CliError> {
    let id = raw_id.unwrap_or("").trim();
    if id.is_empty() {
        return Err(CliError::message("usage: kou devices revoke <id>"));
    }
    let settings = load_settings(cwd)?;
    let port = options.port.or(settings.port).unwrap_or(DEFAULT_PORT);
    let body = serde_json::json!({ "id": id });
    let response = host_command(&settings.data_dir, port, "/devices/revoke", Some(&body))?;
    if response.ok {
        return Ok(CliOutcome::Print(format!("Device {id} revoked.")));
    }
    let detail = serde_json::from_str::<Value>(&response.body).ok();
    let error = detail
        .as_ref()
        .and_then(|value| value.get("error"))
        .and_then(Value::as_str)
        .filter(|error| !error.is_empty())
        .map(str::to_owned);
    Err(CliError::message(error.unwrap_or_else(|| {
        format!("Could not revoke device (status {}).", response.status)
    })))
}

pub(super) fn update(
    cwd: &Path,
    rest: &[String],
    options: &CliOptions,
) -> Result<CliOutcome, CliError> {
    let check = match rest {
        [] => false,
        [flag] if flag == "--check" => true,
        _ => return Ok(CliOutcome::Print(USAGE.to_owned())),
    };
    let settings = load_settings(cwd)?;
    let port = options.port.or(settings.port).unwrap_or(DEFAULT_PORT);
    let response = if check {
        host_command(&settings.data_dir, port, "/update?refresh=1", None)?
    } else {
        let body = serde_json::json!({});
        host_command(&settings.data_dir, port, "/update", Some(&body))?
    };
    let detail = serde_json::from_str::<Value>(&response.body).ok();
    let error = detail
        .as_ref()
        .and_then(|value| value.get("error"))
        .and_then(Value::as_str)
        .filter(|error| !error.is_empty())
        .map(str::to_owned);
    if let Some(error) = error {
        return Err(CliError::message(error));
    }
    if !response.ok {
        return Err(CliError::message(format!(
            "Update failed (status {}).",
            response.status
        )));
    }
    let status = detail.ok_or_else(|| {
        CliError::message("The local server returned an invalid update response.".to_owned())
    })?;
    let text = serde_json::to_string_pretty(&status)
        .map_err(|error| CliError::message(error.to_string()))?;
    Ok(CliOutcome::Print(text))
}

fn host_command(
    data_dir: &Path,
    port: u16,
    path: &str,
    body: Option<&Value>,
) -> Result<HostResponse, CliError> {
    let token = std::fs::read_to_string(host_admin_token_path(data_dir))
        .map(|text| text.trim().to_owned())
        .unwrap_or_default();
    if token.is_empty() {
        return Err(CliError::message(NO_HOST_TOKEN));
    }
    let url = format!("http://127.0.0.1:{port}{path}");
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|error| unreachable_error(port, &error))?;
    runtime.block_on(async {
        let client = reqwest::Client::builder()
            .no_proxy()
            .build()
            .map_err(|error| unreachable_error(port, &error))?;
        let mut request = if body.is_some() {
            client.post(&url)
        } else {
            client.get(&url)
        }
        .header("content-type", "application/json")
        .header("x-kou-host-token", token);
        if let Some(body) = body {
            request = request.body(body.to_string());
        }
        let response = request
            .send()
            .await
            .map_err(|error| unreachable_error(port, &error))?;
        let status = response.status();
        let body = response
            .text()
            .await
            .map_err(|error| unreachable_error(port, &error))?;
        Ok(HostResponse {
            status: status.as_u16(),
            ok: status.is_success(),
            body,
        })
    })
}

fn unreachable_error(port: u16, error: &dyn std::error::Error) -> CliError {
    let mut message = error.to_string();
    let mut source = error.source();
    while let Some(cause) = source {
        let text = cause.to_string();
        if !message.contains(&text) {
            message.push_str(": ");
            message.push_str(&text);
        }
        source = cause.source();
    }
    CliError::message(format!(
        "Could not reach the local server at 127.0.0.1:{port}: {message}"
    ))
}
