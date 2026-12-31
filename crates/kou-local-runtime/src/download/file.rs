use super::{
    CancelToken, DownloadError, DownloadProgress, ModelTransport, ResolvedModelFile, part_path,
};
use crate::cache::hex_encode;
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::Path;

/// Downloads one file into `<dest>.part` through the transport, verifies size and SHA-256,
/// and renames it atomically onto `dest`. Any failure removes the partial file.
pub fn download_file(
    transport: &dyn ModelTransport,
    file: &ResolvedModelFile,
    dest: &Path,
) -> Result<(), DownloadError> {
    download_file_with(transport, file, dest, None, None)
}

/// Same as `download_file`, reporting cumulative progress and honoring a cancel flag. A
/// cancelled or failed transfer removes `<dest>.part` and never touches `dest`.
pub fn download_file_with(
    transport: &dyn ModelTransport,
    file: &ResolvedModelFile,
    dest: &Path,
    progress: Option<&dyn Fn(DownloadProgress)>,
    cancel: Option<&CancelToken>,
) -> Result<(), DownloadError> {
    if cancel.is_some_and(CancelToken::is_cancelled) {
        return Err(DownloadError::Cancelled);
    }
    if let Some(callback) = progress {
        callback(DownloadProgress {
            loaded: 0,
            total: file.size,
        });
    }
    if cancel.is_some_and(CancelToken::is_cancelled) {
        return Err(DownloadError::Cancelled);
    }
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent)?;
    }
    let part = part_path(dest);
    let _ = fs::remove_file(&part);
    let downloaded = (|| -> Result<(u64, String), DownloadError> {
        let mut writer = ProgressWriter::new(File::create(&part)?, file.size, progress, cancel);
        if let Err(err) = transport.fetch_streaming(&file.url, &mut writer) {
            if writer.cancelled || cancel.is_some_and(CancelToken::is_cancelled) {
                return Err(DownloadError::Cancelled);
            }
            return Err(DownloadError::Transport(err));
        }
        writer.flush()?;
        if writer.cancelled || cancel.is_some_and(CancelToken::is_cancelled) {
            return Err(DownloadError::Cancelled);
        }
        let bytes = writer.bytes;
        let digest = hex_encode(&writer.hasher.finalize());
        Ok((bytes, digest))
    })();
    let (actual_size, actual_sha256) = match downloaded {
        Ok(downloaded) => downloaded,
        Err(err) => {
            let _ = fs::remove_file(&part);
            return Err(err);
        }
    };
    if let Some(expected) = file.size
        && actual_size != expected
    {
        let _ = fs::remove_file(&part);
        return Err(DownloadError::SizeMismatch {
            path: file.path.clone(),
            expected,
            actual: actual_size,
        });
    }
    if let Some(expected) = &file.sha256
        && !actual_sha256.eq_ignore_ascii_case(expected)
    {
        let _ = fs::remove_file(&part);
        return Err(DownloadError::HashMismatch {
            path: file.path.clone(),
            expected: expected.to_ascii_lowercase(),
            actual: actual_sha256,
        });
    }
    if cancel.is_some_and(CancelToken::is_cancelled) {
        let _ = fs::remove_file(&part);
        return Err(DownloadError::Cancelled);
    }
    if let Err(err) = fs::rename(&part, dest) {
        let _ = fs::remove_file(&part);
        return Err(DownloadError::Io(err));
    }
    Ok(())
}

struct ProgressWriter<'a> {
    inner: File,
    hasher: Sha256,
    bytes: u64,
    total: Option<u64>,
    progress: Option<&'a dyn Fn(DownloadProgress)>,
    cancel: Option<&'a CancelToken>,
    cancelled: bool,
}

impl<'a> ProgressWriter<'a> {
    fn new(
        inner: File,
        total: Option<u64>,
        progress: Option<&'a dyn Fn(DownloadProgress)>,
        cancel: Option<&'a CancelToken>,
    ) -> Self {
        Self {
            inner,
            hasher: Sha256::new(),
            bytes: 0,
            total,
            progress,
            cancel,
            cancelled: false,
        }
    }

    fn interrupted(&mut self) -> io::Error {
        self.cancelled = true;
        io::Error::other("download cancelled")
    }
}

impl Write for ProgressWriter<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if self.cancel.is_some_and(CancelToken::is_cancelled) {
            return Err(self.interrupted());
        }
        let written = self.inner.write(buf)?;
        self.hasher.update(&buf[..written]);
        self.bytes += written as u64;
        if let Some(callback) = self.progress {
            callback(DownloadProgress {
                loaded: self.bytes,
                total: self.total,
            });
        }
        if self.cancel.is_some_and(CancelToken::is_cancelled) {
            return Err(self.interrupted());
        }
        Ok(written)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}
