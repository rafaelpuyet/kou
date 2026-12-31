use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::voice::cohere_release::{
    COHERE_LOCAL_MODELS, LLAMA_RELEASE, RuntimeRelease, RuntimeVariant, current_arch,
    current_platform, lists_vulkan_device, model_spec, runtime_release,
};
use crate::voice::download::{
    DownloadRequest, DownloadSources, download_verified, extract_archive,
};

const DEVICE_PROBE_TIMEOUT: Duration = Duration::from_secs(10);

pub fn model_root(data_dir: &Path) -> PathBuf {
    data_dir.join("models")
}

pub fn model_dir(data_dir: &Path, model: &str) -> PathBuf {
    model_root(data_dir).join(model)
}

fn bin_dir_for(data_dir: &Path, model: &str, release: &RuntimeRelease) -> PathBuf {
    model_dir(data_dir, model).join(release.dir)
}

/// The llama.cpp runtime is the same for every model: reuse the copy extracted for another.
pub fn existing_binary(data_dir: &Path, release: &RuntimeRelease) -> Option<PathBuf> {
    for (id, _) in COHERE_LOCAL_MODELS {
        let candidate = model_root(data_dir)
            .join(id)
            .join(release.dir)
            .join(release.binary);
        if candidate.exists() {
            return Some(candidate);
        }
    }
    None
}

fn archive_url(sources: &DownloadSources, release: &RuntimeRelease) -> String {
    format!(
        "{}/{}/{}",
        sources.llama_base.trim_end_matches('/'),
        LLAMA_RELEASE,
        release.archive
    )
}

fn file_has_bytes_sync(path: &Path, bytes: u64) -> bool {
    std::fs::metadata(path).is_ok_and(|metadata| metadata.len() == bytes)
}

async fn file_has_bytes(path: &Path, bytes: u64) -> bool {
    tokio::fs::metadata(path)
        .await
        .is_ok_and(|metadata| metadata.len() == bytes)
}

fn runtime_binary_cached(data_dir: &Path, platform: &str, arch: &str) -> bool {
    let Ok(cpu) = runtime_release(platform, RuntimeVariant::Cpu, arch) else {
        return false;
    };
    if existing_binary(data_dir, &cpu).is_some() {
        return true;
    }
    platform == "win32"
        && runtime_release(platform, RuntimeVariant::Vulkan, arch)
            .ok()
            .and_then(|vulkan| existing_binary(data_dir, &vulkan))
            .is_some()
}

/// True when the model files and a runtime binary are already on disk; never spawns a process.
pub fn is_cohere_cached(data_dir: &Path, model: &str) -> bool {
    is_cohere_cached_for(data_dir, model, current_platform(), current_arch())
}

pub fn is_cohere_cached_for(data_dir: &Path, model: &str, platform: &str, arch: &str) -> bool {
    let Ok(spec) = model_spec(model) else {
        return false;
    };
    let dir = model_root(data_dir).join(model);
    file_has_bytes_sync(&dir.join(spec.decoder), spec.decoder_bytes)
        && file_has_bytes_sync(&dir.join(spec.mmproj), spec.mmproj_bytes)
        && runtime_binary_cached(data_dir, platform, arch)
}

async fn install_runtime(
    data_dir: &Path,
    model: &str,
    release: &RuntimeRelease,
    client: &reqwest::Client,
    sources: &DownloadSources,
    on_progress: Option<&(dyn Fn(f64) + Send + Sync)>,
) -> Result<String, String> {
    let bin_dir = bin_dir_for(data_dir, model, release);
    let archive_path = model_dir(data_dir, model).join(release.archive);
    let url = archive_url(sources, release);
    let outcome = async {
        download_verified(
            client,
            DownloadRequest {
                url: &url,
                dest: &archive_path,
                expected_bytes: release.archive_bytes,
                expected_sha256: Some(release.sha256),
                timeout: None,
                label: "local Cohere STT",
                on_progress,
            },
        )
        .await?;
        let strip = usize::from(!release.archive.ends_with(".zip"));
        let archive_path_clone = archive_path.clone();
        let bin_dir_clone = bin_dir.clone();
        tokio::task::spawn_blocking(move || {
            extract_archive(
                &archive_path_clone,
                &bin_dir_clone,
                strip,
                "local Cohere STT could not extract llama.cpp",
            )
        })
        .await
        .map_err(|error| format!("local Cohere STT could not extract llama.cpp: {error}"))??;
        let binary = bin_dir.join(release.binary);
        if !binary.exists() {
            return Err(format!(
                "local Cohere STT: {} is missing from {}",
                release.binary, release.archive
            ));
        }
        Ok::<(), String>(())
    }
    .await;
    let _ = tokio::fs::remove_file(&archive_path).await;
    outcome?;
    Ok(bin_dir.join(release.binary).to_string_lossy().into_owned())
}

/// Downloads the llama.cpp runtime for the chosen variant when it is not cached yet.
pub async fn ensure_runtime(
    data_dir: &Path,
    model: &str,
    release: &RuntimeRelease,
    client: &reqwest::Client,
    sources: &DownloadSources,
    on_progress: Option<&(dyn Fn(f64) + Send + Sync)>,
) -> Result<String, String> {
    if let Some(binary) = existing_binary(data_dir, release) {
        return Ok(binary.to_string_lossy().into_owned());
    }
    tokio::fs::create_dir_all(model_dir(data_dir, model))
        .await
        .map_err(|error| format!("local Cohere STT could not create model directory: {error}"))?;
    install_runtime(data_dir, model, release, client, sources, on_progress).await
}

pub async fn ensure_files(
    data_dir: &Path,
    model: &str,
    variant: RuntimeVariant,
    client: &reqwest::Client,
    sources: &DownloadSources,
    on_progress: Option<&(dyn Fn(f64) + Send + Sync)>,
) -> Result<(), String> {
    let spec = model_spec(model)?;
    let dir = model_dir(data_dir, model);
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|error| format!("local Cohere STT could not create model directory: {error}"))?;
    let release = runtime_release(current_platform(), variant, current_arch())?;
    let model_path = dir.join(spec.decoder);
    let mmproj_path = dir.join(spec.mmproj);
    let hf_base = format!(
        "{}/{}/resolve/{}",
        sources.huggingface_base.trim_end_matches('/'),
        spec.repo,
        spec.revision
    );
    let total_bytes = release.archive_bytes + spec.decoder_bytes + spec.mmproj_bytes;
    let report = |done: f64, fraction: f64, bytes: u64| {
        if let Some(callback) = on_progress {
            callback((done + fraction * bytes as f64) / total_bytes as f64);
        }
    };
    let mut done = 0.0f64;

    let archive_progress = |fraction: f64| report(0.0, fraction, release.archive_bytes);
    ensure_runtime(
        data_dir,
        model,
        &release,
        client,
        sources,
        Some(&archive_progress),
    )
    .await?;
    done += release.archive_bytes as f64;
    report(done, 0.0, 0);

    if !file_has_bytes(&model_path, spec.decoder_bytes).await {
        let url = format!("{hf_base}/{}", spec.decoder);
        let decoder_progress = |fraction: f64| report(done, fraction, spec.decoder_bytes);
        download_verified(
            client,
            DownloadRequest {
                url: &url,
                dest: &model_path,
                expected_bytes: spec.decoder_bytes,
                expected_sha256: None,
                timeout: None,
                label: "local Cohere STT",
                on_progress: Some(&decoder_progress),
            },
        )
        .await?;
    }
    done += spec.decoder_bytes as f64;
    report(done, 0.0, 0);

    if !file_has_bytes(&mmproj_path, spec.mmproj_bytes).await {
        let url = format!("{hf_base}/{}", spec.mmproj);
        let mmproj_progress = |fraction: f64| report(done, fraction, spec.mmproj_bytes);
        download_verified(
            client,
            DownloadRequest {
                url: &url,
                dest: &mmproj_path,
                expected_bytes: spec.mmproj_bytes,
                expected_sha256: None,
                timeout: None,
                label: "local Cohere STT",
                on_progress: Some(&mmproj_progress),
            },
        )
        .await?;
    }
    if let Some(callback) = on_progress {
        callback(1.0);
    }
    Ok(())
}

static PICKED: tokio::sync::Mutex<Option<RuntimeVariant>> = tokio::sync::Mutex::const_new(None);

/// The graphics card when this computer has one that works, else the processor. Decided once.
pub async fn pick_runtime(
    data_dir: &Path,
    model: &str,
    client: &reqwest::Client,
    sources: &DownloadSources,
) -> RuntimeVariant {
    let mut picked = PICKED.lock().await;
    if let Some(variant) = *picked {
        return variant;
    }
    let mut variant = RuntimeVariant::Cpu;
    if has_vulkan_loader()
        && let Ok(release) =
            runtime_release(current_platform(), RuntimeVariant::Vulkan, current_arch())
        && let Ok(binary) = ensure_runtime(data_dir, model, &release, client, sources, None).await
        && probe_vulkan_device(Path::new(&binary)).await
    {
        variant = RuntimeVariant::Vulkan;
    }
    *picked = Some(variant);
    variant
}

/// The graphics card did not start the model: the processor is used from now on.
pub async fn give_up_vulkan() {
    *PICKED.lock().await = Some(RuntimeVariant::Cpu);
}

fn has_vulkan_loader() -> bool {
    if !cfg!(target_os = "windows") {
        return false;
    }
    let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_owned());
    Path::new(&root)
        .join("System32")
        .join("vulkan-1.dll")
        .exists()
}

/// Runs `<binary> --list-devices` and reports whether a Vulkan device is listed.
pub async fn probe_vulkan_device(binary: &Path) -> bool {
    let Some(parent) = binary.parent() else {
        return false;
    };
    let mut command = tokio::process::Command::new(binary);
    command
        .arg("--list-devices")
        .current_dir(parent)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let Ok(Ok(output)) = tokio::time::timeout(DEVICE_PROBE_TIMEOUT, command.output()).await else {
        return false;
    };
    if !output.status.success() {
        return false;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    lists_vulkan_device(&format!("{stdout}{stderr}"))
}
