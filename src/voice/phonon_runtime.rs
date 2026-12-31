use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use crate::voice::cohere_release::{current_arch, current_platform};
use crate::voice::cohere_transcribe::BoxFuture;
use crate::voice::download::{
    DownloadRequest, DownloadSources, download_nonempty, download_verified, extract_archive,
};
use crate::voice::phonon_release::{
    PHONON_RELEASE, PHONON_VOICES_REPO, PHONON_VOICES_REVISION, phonon_model_spec,
    phonon_runtime_release, phonon_voice_names, phonon_voice_spec,
};

const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(10 * 60);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PhononTarget {
    pub language: String,
    pub voice: String,
}

#[derive(Debug, Clone)]
pub struct PhononRequest {
    pub data_dir: PathBuf,
    pub language: String,
    pub voice: String,
    pub text: String,
    pub speed: f64,
    pub output: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PhononOutcome {
    pub voice: String,
}

pub type PhononRunner =
    Arc<dyn Fn(PhononRequest) -> BoxFuture<'static, Result<PhononOutcome, String>> + Send + Sync>;

pub fn phonon_root(data_dir: &Path) -> PathBuf {
    data_dir.join("voice").join("phonon")
}

pub fn model_dir(data_dir: &Path, language: &str) -> Result<PathBuf, String> {
    let spec = phonon_model_spec(language)?;
    let repo_name = spec
        .repo
        .split('/')
        .nth(1)
        .map(str::to_owned)
        .unwrap_or_else(|| format!("phonon-40m-{language}"));
    Ok(phonon_root(data_dir).join("models").join(repo_name))
}

pub fn binary_path(data_dir: &Path, platform: &str, arch: &str) -> Result<PathBuf, String> {
    let release = phonon_runtime_release(platform, arch)
        .ok_or_else(|| format!("local Phonon voice is not available on {platform}-{arch}"))?;
    Ok(phonon_root(data_dir)
        .join("bin")
        .join(release.dir)
        .join(release.binary))
}

pub fn binary_path_current(data_dir: &Path) -> Result<PathBuf, String> {
    binary_path(data_dir, current_platform(), current_arch())
}

pub fn voice_file_path(data_dir: &Path, language: &str, name: &str) -> Result<PathBuf, String> {
    let spec = phonon_voice_spec(language, name).ok_or_else(|| {
        format!(
            "unknown local voice \"{name}\" for language \"{language}\" (available: {})",
            phonon_voice_names(language).join(", ")
        )
    })?;
    Ok(phonon_root(data_dir)
        .join("voices")
        .join(language)
        .join(spec.file))
}

fn file_has_bytes_sync(path: &Path, bytes: u64) -> bool {
    std::fs::metadata(path).is_ok_and(|metadata| metadata.len() == bytes)
}

async fn file_has_bytes(path: &Path, bytes: u64) -> bool {
    tokio::fs::metadata(path)
        .await
        .is_ok_and(|metadata| metadata.len() == bytes)
}

/// True when the runtime binary, the language model and the selected voice are on disk.
pub fn phonon_assets_cached(data_dir: &Path, target: &PhononTarget) -> bool {
    phonon_assets_cached_for(data_dir, target, current_platform(), current_arch())
}

pub fn phonon_assets_cached_for(
    data_dir: &Path,
    target: &PhononTarget,
    platform: &str,
    arch: &str,
) -> bool {
    let Ok(binary) = binary_path(data_dir, platform, arch) else {
        return false;
    };
    if !binary.exists() {
        return false;
    }
    let Ok(spec) = phonon_model_spec(&target.language) else {
        return false;
    };
    let Ok(dir) = model_dir(data_dir, &target.language) else {
        return false;
    };
    if !spec
        .files
        .iter()
        .all(|file| file_has_bytes_sync(&dir.join(file.name), file.bytes))
    {
        return false;
    }
    let name = target.voice.trim();
    if name.is_empty() {
        return true;
    }
    let Some(voice) = phonon_voice_spec(&target.language, name) else {
        return false;
    };
    let path = phonon_root(data_dir)
        .join("voices")
        .join(&target.language)
        .join(voice.file);
    std::fs::metadata(path).is_ok_and(|metadata| metadata.len() > 0)
}

async fn ensure_runtime(
    data_dir: &Path,
    client: &reqwest::Client,
    sources: &DownloadSources,
    platform: &str,
    arch: &str,
) -> Result<(), String> {
    let release = phonon_runtime_release(platform, arch)
        .ok_or_else(|| format!("local Phonon voice is not available on {platform}-{arch}"))?;
    let binary = binary_path(data_dir, platform, arch)?;
    if binary.exists() {
        return Ok(());
    }
    let dir = phonon_root(data_dir).join("bin");
    let archive_path = dir.join(release.archive);
    let url = format!(
        "{}/v{}/{}",
        sources.phonon_releases_base.trim_end_matches('/'),
        PHONON_RELEASE,
        release.archive
    );
    let outcome = async {
        download_verified(
            client,
            DownloadRequest {
                url: &url,
                dest: &archive_path,
                expected_bytes: release.bytes,
                expected_sha256: Some(release.sha256),
                timeout: Some(DOWNLOAD_TIMEOUT),
                label: "local Phonon",
                on_progress: None,
            },
        )
        .await?;
        let archive_clone = archive_path.clone();
        let dir_clone = dir.clone();
        tokio::task::spawn_blocking(move || {
            extract_archive(
                &archive_clone,
                &dir_clone,
                0,
                "local Phonon could not extract the runtime",
            )
        })
        .await
        .map_err(|error| format!("local Phonon could not extract the runtime: {error}"))??;
        if !binary.exists() {
            return Err(format!(
                "local Phonon runtime is missing {} after extraction",
                release.binary
            ));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            tokio::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755))
                .await
                .map_err(|error| {
                    format!("local Phonon could not mark runtime executable: {error}")
                })?;
        }
        Ok::<(), String>(())
    }
    .await;
    let _ = tokio::fs::remove_file(&archive_path).await;
    outcome
}

async fn ensure_model(
    data_dir: &Path,
    language: &str,
    client: &reqwest::Client,
    sources: &DownloadSources,
) -> Result<(), String> {
    let spec = phonon_model_spec(language)?;
    let dir = model_dir(data_dir, language)?;
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|error| format!("local Phonon could not create model directory: {error}"))?;
    let hf_base = format!(
        "{}/{}/resolve/{}",
        sources.huggingface_base.trim_end_matches('/'),
        spec.repo,
        spec.revision
    );
    for file in spec.files {
        let dest = dir.join(file.name);
        if file_has_bytes(&dest, file.bytes).await {
            continue;
        }
        let url = format!("{hf_base}/{}", file.name);
        download_verified(
            client,
            DownloadRequest {
                url: &url,
                dest: &dest,
                expected_bytes: file.bytes,
                expected_sha256: None,
                timeout: Some(DOWNLOAD_TIMEOUT),
                label: "local Phonon",
                on_progress: None,
            },
        )
        .await?;
    }
    Ok(())
}

async fn ensure_voice(
    data_dir: &Path,
    language: &str,
    name: &str,
    client: &reqwest::Client,
    sources: &DownloadSources,
) -> Result<(), String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let spec = phonon_voice_spec(language, trimmed).ok_or_else(|| {
        format!(
            "unknown local voice \"{trimmed}\" for language \"{language}\" (available: {})",
            phonon_voice_names(language).join(", ")
        )
    })?;
    let dest = phonon_root(data_dir)
        .join("voices")
        .join(language)
        .join(&spec.file);
    if std::fs::metadata(&dest).is_ok_and(|metadata| metadata.len() > 0) {
        return Ok(());
    }
    let url = format!(
        "{}/{}/resolve/{}/voices/{}",
        sources.huggingface_base.trim_end_matches('/'),
        PHONON_VOICES_REPO,
        PHONON_VOICES_REVISION,
        spec.file
    );
    download_nonempty(
        client,
        &url,
        &dest,
        Some(DOWNLOAD_TIMEOUT),
        "local Phonon voice",
    )
    .await
}

async fn ensure_installed_for(
    data_dir: &Path,
    target: &PhononTarget,
    client: &reqwest::Client,
    sources: &DownloadSources,
    platform: &str,
    arch: &str,
) -> Result<PathBuf, String> {
    let language = target.language.trim();
    let voice = target.voice.trim();
    ensure_runtime(data_dir, client, sources, platform, arch).await?;
    ensure_model(data_dir, language, client, sources).await?;
    ensure_voice(data_dir, language, voice, client, sources).await?;
    binary_path(data_dir, platform, arch)
}

/// Downloads the runtime, language model and selected voice when missing.
pub async fn ensure_phonon_installed(
    data_dir: &Path,
    target: &PhononTarget,
    client: &reqwest::Client,
    sources: &DownloadSources,
) -> Result<PathBuf, String> {
    ensure_installed_for(
        data_dir,
        target,
        client,
        sources,
        current_platform(),
        current_arch(),
    )
    .await
}

/// Provisions the runtime, language model and selected voice without starting a worker.
pub async fn warm_phonon(data_dir: &Path, target: &PhononTarget) -> Result<(), String> {
    let client = crate::voice::download::provisioning_client();
    let sources = DownloadSources::default();
    ensure_phonon_installed(data_dir, target, &client, &sources).await?;
    Ok(())
}

pub use crate::voice::phonon_synth::{
    phonon_args, phonon_duration_delta, run_phonon, run_phonon_binary,
};
