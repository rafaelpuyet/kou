use std::path::Path;
use std::time::Duration;

use tokio::process::Command;

use crate::voice::download::DownloadSources;
use crate::voice::phonon_process::synthesis_limit;
use crate::voice::phonon_runtime::{
    PhononOutcome, PhononRequest, PhononTarget, ensure_phonon_installed, model_dir, voice_file_path,
};

const SYNTH_TIMEOUT_MS: u64 = 120_000;

/// Maps the person's speed multiplier (1 = natural) to the engine's duration_delta condition.
pub fn phonon_duration_delta(speed: f64) -> String {
    if !speed.is_finite() || speed <= 0.0 {
        return String::new();
    }
    let delta = (1.0 / speed - 1.0).clamp(-0.5, 0.5);
    if delta.abs() < 0.005 {
        return String::new();
    }
    format!("{delta:.2}")
}

pub fn phonon_args(
    data_dir: &Path,
    language: &str,
    voice: &str,
    speed: f64,
    output: &Path,
    text: &str,
) -> Result<Vec<String>, String> {
    let language = language.trim();
    let voice = voice.trim();
    let model = model_dir(data_dir, language)?;
    let mut args = vec![
        "--model".to_owned(),
        model.to_string_lossy().into_owned(),
        "--lang".to_owned(),
        language.to_owned(),
        "--quant".to_owned(),
        "q8".to_owned(),
        "--device".to_owned(),
        "cpu".to_owned(),
    ];
    if !voice.is_empty() {
        args.push("--voice".to_owned());
        args.push(
            voice_file_path(data_dir, language, voice)?
                .to_string_lossy()
                .into_owned(),
        );
    }
    let delta = phonon_duration_delta(speed);
    if !delta.is_empty() {
        args.push("--condition".to_owned());
        args.push(format!("duration_delta={delta}"));
    }
    args.push("-o".to_owned());
    args.push(output.to_string_lossy().into_owned());
    args.push("--".to_owned());
    args.push(text.to_owned());
    Ok(args)
}

fn tail_chars(value: &str, limit: usize) -> String {
    let trimmed = value.trim();
    let count = trimmed.chars().count();
    if count <= limit {
        trimmed.to_owned()
    } else {
        trimmed.chars().skip(count - limit).collect()
    }
}

pub async fn run_phonon_binary(
    binary: &Path,
    args: &[String],
    cwd: &Path,
    timeout: Duration,
) -> Result<(), String> {
    let mut command = Command::new(binary);
    command
        .args(args)
        .current_dir(cwd)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let child = command
        .spawn()
        .map_err(|error| format!("ptts could not start: {error}"))?;
    let output = match tokio::time::timeout(timeout, child.wait_with_output()).await {
        Ok(Ok(output)) => output,
        Ok(Err(error)) => return Err(format!("ptts could not run: {error}")),
        Err(_) => {
            return Err(format!("ptts timed out after {} ms", timeout.as_millis()));
        }
    };
    if !output.status.success() {
        let code = output.status.code().unwrap_or(-1);
        let stderr = String::from_utf8_lossy(&output.stderr);
        let trimmed = stderr.trim();
        let last = trimmed
            .lines()
            .last()
            .filter(|line| !line.is_empty())
            .unwrap_or("no output");
        return Err(format!("ptts exited {code}: {}", tail_chars(last, 300)));
    }
    Ok(())
}

pub async fn run_phonon(request: &PhononRequest) -> Result<PhononOutcome, String> {
    let client = reqwest::Client::new();
    let sources = DownloadSources::default();
    let language = request.language.trim();
    let voice = request.voice.trim();
    let target = PhononTarget {
        language: language.to_owned(),
        voice: voice.to_owned(),
    };
    let binary = ensure_phonon_installed(&request.data_dir, &target, &client, &sources).await?;
    if let Some(parent) = request
        .output
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
    {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|error| format!("local Phonon could not create output directory: {error}"))?;
    }
    let args = phonon_args(
        &request.data_dir,
        language,
        voice,
        request.speed,
        &request.output,
        &request.text,
    )?;
    let timeout = Duration::from_millis(synthesis_limit(SYNTH_TIMEOUT_MS, &request.text));
    run_phonon_binary(&binary, &args, &request.data_dir, timeout).await?;
    Ok(PhononOutcome {
        voice: if voice.is_empty() {
            "default".to_owned()
        } else {
            voice.to_owned()
        },
    })
}
