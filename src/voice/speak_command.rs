use std::path::Path;
use std::time::Duration;

use tokio::process::Command;

use crate::config::VoiceFormat;
use crate::voice::speak_engines::{AttemptFailure, VoiceRuntimeDeps, clipped, short_id};
use crate::voice::speak_types::{
    SpeechFormat, TtsFailureReason, TtsOk, VoiceSettings, format_name,
};

const COMMAND_TIMEOUT_MS: u64 = 60_000;

fn uuid_like() -> String {
    let high = rand::random::<u64>();
    let low = rand::random::<u64>();
    let hex = format!("{high:016x}{low:016x}");
    format!(
        "{}-{}-4{}-a{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[13..16],
        &hex[17..20],
        &hex[20..32]
    )
}

fn edge_removed_attempt() -> AttemptFailure {
    AttemptFailure {
        reason: TtsFailureReason::EngineUnavailable,
        message:
            "Edge TTS was removed: set voice.provider to \"phonon\", \"openai\" or one of voice.providers"
                .to_owned(),
    }
}

pub(crate) async fn synthesize_command_attempt(
    provider: &str,
    text: &str,
    settings: &VoiceSettings,
    dir: &Path,
    deps: &VoiceRuntimeDeps,
) -> Result<TtsOk, AttemptFailure> {
    let Some(cfg) = settings.providers.get(provider) else {
        let known: Vec<&str> = settings.providers.keys().map(String::as_str).collect();
        let listed = if known.is_empty() {
            "none".to_owned()
        } else {
            known.join(", ")
        };
        return Err(AttemptFailure {
            reason: TtsFailureReason::EngineUnavailable,
            message: format!(
                "no voice engine named \"{provider}\" is configured (voice.providers: {listed})"
            ),
        });
    };
    let target = dir
        .join("voice")
        .join(format!("tts-{}.{}", short_id(), format_name(cfg.format)));
    let target_text = target.to_string_lossy().into_owned();
    let args: Vec<String> = cfg
        .args
        .iter()
        .map(|arg| {
            arg.replace("{text}", text)
                .replace("{output}", &target_text)
        })
        .collect();
    if !args.iter().any(|arg| arg.contains(&target_text)) {
        return Err(AttemptFailure {
            reason: TtsFailureReason::ProviderFailed,
            message: format!("voice engine \"{provider}\" must write to {{output}}"),
        });
    }
    if let Some(parent) = target.parent()
        && let Err(error) = tokio::fs::create_dir_all(parent).await
    {
        return Err(AttemptFailure {
            reason: TtsFailureReason::ProviderFailed,
            message: format!(
                "voice engine \"{provider}\" failed ({})",
                clipped(&error.to_string(), 300)
            ),
        });
    }
    let timeout_ms = deps.command_timeout_ms.unwrap_or(COMMAND_TIMEOUT_MS);
    let timeout = Duration::from_millis(timeout_ms);
    let mut command = Command::new(&cfg.command);
    command
        .args(&args)
        .current_dir(dir)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.as_std_mut().creation_flags(0x0800_0000);
    }
    match tokio::time::timeout(timeout, command.output()).await {
        Ok(Ok(output)) => {
            let code = output.status.code().unwrap_or(-1);
            if code != 0 {
                let stderr = String::from_utf8_lossy(&output.stderr);
                let detail = clipped(stderr.trim(), 300);
                Err(AttemptFailure {
                    reason: TtsFailureReason::ProviderFailed,
                    message: format!("voice engine \"{provider}\" exited {code}: {detail}"),
                })
            } else {
                match tokio::fs::read(&target).await {
                    Ok(bytes) => Ok(TtsOk {
                        path: target_text,
                        bytes: bytes.len(),
                        voice: provider.to_owned(),
                        provider: provider.to_owned(),
                        format: cfg.format,
                    }),
                    Err(error) => Err(AttemptFailure {
                        reason: TtsFailureReason::ProviderFailed,
                        message: format!(
                            "voice engine \"{provider}\" failed ({})",
                            clipped(&error.to_string(), 300)
                        ),
                    }),
                }
            }
        }
        Ok(Err(error)) => Err(AttemptFailure {
            reason: TtsFailureReason::ProviderFailed,
            message: format!(
                "voice engine \"{provider}\" failed ({})",
                clipped(&error.to_string(), 300)
            ),
        }),
        Err(_) => Err(AttemptFailure {
            reason: TtsFailureReason::ProviderFailed,
            message: format!(
                "voice engine \"{provider}\" failed (Command timed out: it exceeded the {timeout_ms} ms limit)"
            ),
        }),
    }
}

/// External engines that emit another format are converted to mono 16 kHz WAV.
pub async fn to_wav_bytes(
    bytes: &[u8],
    format: SpeechFormat,
    dir: &Path,
) -> Result<Vec<u8>, String> {
    if format == VoiceFormat::Wav {
        return Ok(bytes.to_vec());
    }
    let folder = dir.join("voice");
    tokio::fs::create_dir_all(&folder)
        .await
        .map_err(|error| error.to_string())?;
    let input = folder.join(format!("tts-in-{}.{}", uuid_like(), format_name(format)));
    let output = folder.join(format!("tts-out-{}.wav", uuid_like()));
    tokio::fs::write(&input, bytes)
        .await
        .map_err(|error| error.to_string())?;
    let result = async {
        let mut command = Command::new("ffmpeg");
        command
            .args([
                "-nostdin",
                "-loglevel",
                "error",
                "-y",
                "-i",
                &input.to_string_lossy(),
                "-ar",
                "16000",
                "-ac",
                "1",
                &output.to_string_lossy(),
            ])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        let status = command.status().await.map_err(|error| error.to_string())?;
        if !status.success() {
            return Err(format!("ffmpeg exited {}", status.code().unwrap_or(-1)));
        }
        tokio::fs::read(&output)
            .await
            .map_err(|error| error.to_string())
    }
    .await;
    let _ = tokio::fs::remove_file(&input).await;
    let _ = tokio::fs::remove_file(&output).await;
    result
}

pub fn is_edge_removed() -> AttemptFailure {
    edge_removed_attempt()
}
