use std::fs::{self, File};
use std::io;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use futures_util::StreamExt;
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;

#[derive(Debug, Clone)]
pub struct DownloadSources {
    pub llama_base: String,
    pub huggingface_base: String,
    pub phonon_releases_base: String,
}

impl Default for DownloadSources {
    fn default() -> Self {
        Self {
            llama_base: "https://github.com/ggml-org/llama.cpp/releases/download".to_owned(),
            huggingface_base: "https://huggingface.co".to_owned(),
            phonon_releases_base: "https://github.com/gradium-ai/xn-ptts/releases/download"
                .to_owned(),
        }
    }
}

pub struct DownloadRequest<'a, 'p> {
    pub url: &'a str,
    pub dest: &'a Path,
    pub expected_bytes: u64,
    pub expected_sha256: Option<&'a str>,
    pub timeout: Option<Duration>,
    /// Product label for error messages, e.g. `local Cohere STT`.
    pub label: &'a str,
    pub on_progress: Option<&'p (dyn Fn(f64) + Send + Sync + 'p)>,
}

pub fn provisioning_client() -> reqwest::Client {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

fn part_path(dest: &Path) -> PathBuf {
    PathBuf::from(format!("{}.part", dest.display()))
}

async fn remove_part(part: &Path) {
    let _ = tokio::fs::remove_file(part).await;
}

pub async fn download_verified(
    client: &reqwest::Client,
    request: DownloadRequest<'_, '_>,
) -> Result<(), String> {
    let DownloadRequest {
        url,
        dest,
        expected_bytes,
        expected_sha256,
        timeout,
        label,
        on_progress,
    } = request;
    let part = part_path(dest);
    let _ = tokio::fs::remove_file(&part).await;
    let mut builder = client.get(url);
    if let Some(timeout) = timeout {
        builder = builder.timeout(timeout);
    }
    let response = builder.send().await.map_err(|error| error.to_string())?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!(
            "{label} download failed: HTTP {} for {url}",
            status.as_u16()
        ));
    }
    if let Some(parent) = dest.parent() {
        tokio::fs::create_dir_all(parent).await.map_err(|error| {
            format!(
                "{} download could not create {}: {error}",
                label,
                parent.display()
            )
        })?;
    }
    let mut file = match tokio::fs::File::create(&part).await {
        Ok(file) => file,
        Err(error) => {
            return Err(format!(
                "{label} download could not write {}: {error}",
                part.display()
            ));
        }
    };
    let mut loaded: u64 = 0;
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = match chunk {
            Ok(chunk) => chunk,
            Err(error) => {
                remove_part(&part).await;
                return Err(format!("{label} download failed: {error} for {url}"));
            }
        };
        if let Err(error) = file.write_all(&chunk).await {
            remove_part(&part).await;
            return Err(format!(
                "{label} download could not write {}: {error}",
                part.display()
            ));
        }
        loaded += chunk.len() as u64;
        if let Some(report) = on_progress {
            let fraction = if expected_bytes > 0 {
                (loaded as f64 / expected_bytes as f64).min(1.0)
            } else {
                1.0
            };
            report(fraction);
        }
    }
    if let Err(error) = file.flush().await {
        remove_part(&part).await;
        return Err(format!(
            "{label} download could not write {}: {error}",
            part.display()
        ));
    }
    drop(file);
    if loaded != expected_bytes {
        remove_part(&part).await;
        return Err(format!(
            "{label} download got {loaded} bytes, expected {expected_bytes}: {url}"
        ));
    }
    if let Some(expected) = expected_sha256 {
        let digest = match tokio::fs::read(&part).await {
            Ok(bytes) => hex_sha256(&bytes),
            Err(error) => {
                remove_part(&part).await;
                return Err(format!("{label} download could not be verified: {error}"));
            }
        };
        if !digest.eq_ignore_ascii_case(expected) {
            remove_part(&part).await;
            let name = dest
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default();
            return Err(format!("{label} runtime checksum mismatch for {name}"));
        }
    }
    if let Err(error) = tokio::fs::rename(&part, dest).await {
        remove_part(&part).await;
        return Err(format!(
            "{label} download could not move {} into place: {error}",
            dest.display()
        ));
    }
    Ok(())
}

pub fn hex_sha256(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub async fn download_nonempty(
    client: &reqwest::Client,
    url: &str,
    dest: &Path,
    timeout: Option<Duration>,
    label: &str,
) -> Result<(), String> {
    let mut builder = client.get(url);
    if let Some(timeout) = timeout {
        builder = builder.timeout(timeout);
    }
    let response = builder.send().await.map_err(|error| error.to_string())?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!(
            "{label} download failed: HTTP {} for {url}",
            status.as_u16()
        ));
    }
    let bytes = response.bytes().await.map_err(|error| error.to_string())?;
    if bytes.is_empty() {
        return Err(format!("{label} download returned no data: {url}"));
    }
    if let Some(parent) = dest.parent() {
        tokio::fs::create_dir_all(parent).await.map_err(|error| {
            format!(
                "{label} download could not create {}: {error}",
                parent.display()
            )
        })?;
    }
    let part = part_path(dest);
    let _ = tokio::fs::remove_file(&part).await;
    tokio::fs::write(&part, &bytes).await.map_err(|error| {
        format!(
            "{label} download could not write {}: {error}",
            part.display()
        )
    })?;
    if let Err(error) = tokio::fs::rename(&part, dest).await {
        remove_part(&part).await;
        return Err(format!(
            "{label} download could not move {} into place: {error}",
            dest.display()
        ));
    }
    Ok(())
}

pub fn extract_archive(
    archive: &Path,
    dest: &Path,
    strip_components: usize,
    error_prefix: &str,
) -> Result<(), String> {
    fs::create_dir_all(dest).map_err(|error| format!("{error_prefix}: {error}"))?;
    let name = archive
        .file_name()
        .map(|name| name.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    if name.ends_with(".zip") {
        extract_zip(archive, dest, strip_components)
    } else {
        extract_tar_gz(archive, dest, strip_components)
    }
    .map_err(|error| format!("{error_prefix}: {error}"))
}

fn safe_relative(path: &Path, strip_components: usize) -> Option<PathBuf> {
    let mut kept = PathBuf::new();
    for (index, component) in path.components().enumerate() {
        match component {
            Component::Normal(part) => {
                if index >= strip_components {
                    kept.push(part);
                }
            }
            _ => return None,
        }
    }
    (!kept.as_os_str().is_empty()).then_some(kept)
}

fn extract_zip(archive: &Path, dest: &Path, strip_components: usize) -> io::Result<()> {
    let file = File::open(archive)?;
    let mut zip = zip::ZipArchive::new(file)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error.to_string()))?;
    for index in 0..zip.len() {
        let mut entry = zip
            .by_index(index)
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error.to_string()))?;
        let Some(relative) = entry
            .enclosed_name()
            .and_then(|path| safe_relative(&path, strip_components))
        else {
            continue;
        };
        let target = dest.join(relative);
        if entry.is_dir() {
            fs::create_dir_all(&target)?;
            continue;
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut out = File::create(&target)?;
        io::copy(&mut entry, &mut out)?;
    }
    Ok(())
}

fn extract_tar_gz(archive: &Path, dest: &Path, strip_components: usize) -> io::Result<()> {
    let file = File::open(archive)?;
    let decoder = flate2::read::GzDecoder::new(file);
    let mut tar = tar::Archive::new(decoder);
    for entry in tar.entries()? {
        let mut entry = entry?;
        let path = entry.path()?.into_owned();
        let Some(relative) = safe_relative(&path, strip_components) else {
            continue;
        };
        let target = dest.join(relative);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        entry.unpack(&target)?;
    }
    Ok(())
}
