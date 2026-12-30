// Self-update of the server itself: Docker code volume and bare-metal / single-folder installs.
// The release payload is downloaded, verified, extracted next to its destination and swapped
// atomically; the supervisor then restarts the process with the new code.
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use kou_protocol::{UpdateAsset, UpdateManifest};

use super::extract::{copy_dir_recursive, verify_payload};
use super::feed::update_asset_url;
use super::hash::sha256_hex;
use super::install::{
    ExitFn, ExtractFn, NowMsFn, ResolvedInstallOptions, ServerInstallOptions, ServerLayout,
    WaitForIdle, apply_failure,
};
use super::pending::{
    PendingAppItem, PendingUpdate, clear_pending, read_current_link, remove_link, remove_path,
    symlink_dir, write_pending,
};
use super::transport::{TransportError, UpdateTransport};
use super::{ApplyReporter, RESTART_CODE, SWAPPED_ITEMS, UpdateError};

#[derive(Clone)]
pub struct ServerInstall {
    pub layout: Option<ServerLayout>,
    data_dir: PathBuf,
    feed_url: String,
    transport: Arc<dyn UpdateTransport>,
    extract: ExtractFn,
    exit: ExitFn,
    restart_delay_ms: u64,
    wait_for_idle: WaitForIdle,
    now_ms: NowMsFn,
    node_version: Option<String>,
    download_timeout_ms: u64,
}

fn io_error(error: impl ToString) -> UpdateError {
    UpdateError::new(error.to_string())
}

async fn download_verified(
    transport: &dyn UpdateTransport,
    url: &str,
    file: &Path,
    asset: &UpdateAsset,
    timeout_ms: u64,
) -> Result<(), UpdateError> {
    let response = transport
        .get(url, "application/octet-stream", timeout_ms)
        .await
        .map_err(|error| match error {
            TransportError::Timeout => UpdateError::new("The update download timed out."),
            TransportError::Failed(message) => UpdateError::new(message),
        })?;
    if !(200..300).contains(&response.status) {
        return Err(UpdateError::new(format!(
            "The update download responded with status {}.",
            response.status
        )));
    }
    let size = u64::try_from(asset.size).ok();
    if response
        .content_length
        .zip(size)
        .is_some_and(|(declared, expected)| declared > expected)
        || size != Some(response.body.len() as u64)
    {
        return Err(UpdateError::new("The update download failed verification."));
    }
    if !sha256_hex(&response.body).eq_ignore_ascii_case(&asset.sha256) {
        return Err(UpdateError::new("The update download failed verification."));
    }
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent).map_err(io_error)?;
    }
    fs::write(file, &response.body).map_err(io_error)
}

fn clear_pending_and(data_dir: &Path, other: impl FnOnce()) {
    other();
    clear_pending(data_dir);
}

impl ServerInstall {
    pub fn new(options: ServerInstallOptions) -> Self {
        let resolved = ResolvedInstallOptions::resolve(options);
        Self {
            layout: resolved.layout,
            data_dir: resolved.data_dir,
            feed_url: resolved.feed_url,
            transport: resolved.transport,
            extract: resolved.extract,
            exit: resolved.exit,
            restart_delay_ms: resolved.restart_delay_ms,
            wait_for_idle: resolved.wait_for_idle,
            now_ms: resolved.now_ms,
            node_version: resolved.node_version,
            download_timeout_ms: resolved.download_timeout_ms,
        }
    }

    pub fn can_apply(&self, manifest: &UpdateManifest) -> bool {
        apply_failure(&self.layout, manifest, self.node_version.as_deref()).is_none()
    }

    pub fn apply(
        &self,
        manifest: UpdateManifest,
        report: ApplyReporter,
    ) -> Result<(), UpdateError> {
        let Some(layout) = self.layout.clone() else {
            return Err(UpdateError::new("This instance cannot update itself."));
        };
        if let Some(failure) = apply_failure(
            &Some(layout.clone()),
            &manifest,
            self.node_version.as_deref(),
        ) {
            return Err(UpdateError::new(failure));
        }
        let Some(asset) = manifest.server.clone() else {
            return Err(UpdateError::new("This update has no server package."));
        };
        let install = self.clone();
        let handle = tokio::runtime::Handle::try_current()
            .map_err(|_| UpdateError::new("The update could not be applied."))?;
        handle.spawn(async move {
            if let Err(error) = install.run(layout, manifest, asset).await {
                crate::log_warn!("[update] {error}");
                report(error.0);
            }
        });
        Ok(())
    }

    async fn run(
        self,
        layout: ServerLayout,
        manifest: UpdateManifest,
        asset: UpdateAsset,
    ) -> Result<(), UpdateError> {
        let downloads = self.data_dir.join("update").join("downloads");
        fs::create_dir_all(&downloads).map_err(io_error)?;
        let file_name = Path::new(&asset.file)
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("package");
        let archive = downloads.join(format!("{}-{file_name}", manifest.version));
        let url = update_asset_url(&self.feed_url, &manifest.version, &asset.file);
        crate::log_info!("[update] downloading {} from {url}", manifest.version);
        let outcome = async {
            download_verified(
                self.transport.as_ref(),
                &url,
                &archive,
                &asset,
                self.download_timeout_ms,
            )
            .await?;
            let staged = match &layout {
                ServerLayout::CodeVolume { code_dir, .. } => {
                    self.stage_code_volume(code_dir, &manifest.version, &archive)?
                }
                ServerLayout::AppDir { app_root, .. } => {
                    self.stage_app_dir(app_root, &manifest.version, &archive)?
                }
            };
            (self.wait_for_idle)().await;
            match &layout {
                ServerLayout::CodeVolume { code_dir, .. } => {
                    self.swap_code_volume(code_dir, &manifest.version, &staged)?
                }
                ServerLayout::AppDir { app_root, .. } => {
                    self.swap_app_dir(app_root, &manifest.version, &staged)?
                }
            }
            Ok::<(), UpdateError>(())
        }
        .await;
        let _ = fs::remove_file(&archive);
        outcome?;
        crate::log_info!("[update] {} staged; restarting", manifest.version);
        if self.restart_delay_ms == 0 {
            (self.exit)(RESTART_CODE);
        } else {
            let exit = self.exit.clone();
            let delay = self.restart_delay_ms;
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
                exit(RESTART_CODE);
            });
        }
        Ok(())
    }

    fn stage_code_volume(
        &self,
        code_dir: &Path,
        version: &str,
        archive: &Path,
    ) -> Result<PathBuf, UpdateError> {
        let releases = code_dir.join("releases");
        fs::create_dir_all(&releases).map_err(io_error)?;
        let release_dir = releases.join(version);
        let _ = remove_path(&release_dir);
        fs::create_dir_all(&release_dir).map_err(io_error)?;
        let staged = (|| -> Result<(), UpdateError> {
            (self.extract)(archive, &release_dir)?;
            verify_payload(&release_dir)?;
            let protocol = release_dir.join("packages").join("protocol");
            let linked = release_dir
                .join("node_modules")
                .join("@kou")
                .join("protocol");
            fs::create_dir_all(&linked).map_err(io_error)?;
            fs::copy(protocol.join("package.json"), linked.join("package.json"))
                .map_err(io_error)?;
            copy_dir_recursive(&protocol.join("dist"), &linked.join("dist")).map_err(io_error)?;
            Ok(())
        })();
        if let Err(error) = staged {
            let _ = remove_path(&release_dir);
            return Err(error);
        }
        Ok(release_dir)
    }

    fn stage_app_dir(
        &self,
        app_root: &Path,
        version: &str,
        archive: &Path,
    ) -> Result<PathBuf, UpdateError> {
        let stage_dir = app_root.join(format!(".update-{version}"));
        let _ = remove_path(&stage_dir);
        fs::create_dir_all(&stage_dir).map_err(io_error)?;
        let staged = (self.extract)(archive, &stage_dir).and_then(|()| verify_payload(&stage_dir));
        if let Err(error) = staged {
            let _ = remove_path(&stage_dir);
            return Err(error);
        }
        Ok(stage_dir)
    }

    fn swap_code_volume(
        &self,
        code_dir: &Path,
        version: &str,
        release_dir: &Path,
    ) -> Result<(), UpdateError> {
        let link = code_dir.join("current");
        let existing = fs::symlink_metadata(&link).ok();
        if existing
            .as_ref()
            .is_some_and(|metadata| !metadata.file_type().is_symlink())
        {
            let _ = remove_path(release_dir);
            return Err(UpdateError::new("The update could not be applied."));
        }
        let previous = if existing.is_some() {
            read_current_link(&link)
        } else {
            None
        };
        write_pending(
            &self.data_dir,
            &PendingUpdate::CodeVolume {
                version: version.to_owned(),
                code_dir: code_dir.to_path_buf(),
                release_dir: release_dir.to_path_buf(),
                previous: previous.clone(),
                at: (self.now_ms)(),
                database_backup: None,
            },
        )?;
        let tmp = code_dir.join(format!(".current-{}", std::process::id()));
        let _ = remove_link(&tmp);
        let target = Path::new("releases").join(version);
        if symlink_dir(&target, &tmp).is_err() {
            let _ = remove_path(release_dir);
            clear_pending(&self.data_dir);
            return Err(UpdateError::new("The update could not be applied."));
        }
        let mut removed_link = false;
        let renamed = match fs::rename(&tmp, &link) {
            Ok(()) => Ok(()),
            Err(_) => {
                // Windows cannot rename a symlink over an existing directory symlink.
                if remove_link(&link).is_ok() {
                    removed_link = true;
                    fs::rename(&tmp, &link)
                } else {
                    Err(io::Error::other("could not replace the current link"))
                }
            }
        };
        if renamed.is_err() {
            let _ = remove_link(&tmp);
            if removed_link && let Some(previous) = &previous {
                let _ = symlink_dir(previous, &link);
            }
            let _ = remove_path(release_dir);
            clear_pending(&self.data_dir);
            return Err(UpdateError::new("The update could not be applied."));
        }
        Ok(())
    }

    fn swap_app_dir(
        &self,
        app_root: &Path,
        version: &str,
        stage_dir: &Path,
    ) -> Result<(), UpdateError> {
        let backup_dir = app_root.join(".update-backup");
        let _ = remove_path(&backup_dir);
        fs::create_dir_all(&backup_dir).map_err(io_error)?;
        let entries: Vec<(PathBuf, PendingAppItem)> = SWAPPED_ITEMS
            .iter()
            .filter_map(|relative| {
                let source = stage_dir.join(relative);
                if !source.exists() {
                    return None;
                }
                let target = app_root.join(relative);
                let backup = backup_dir.join(relative);
                let had_backup = target.exists();
                Some((
                    source,
                    PendingAppItem {
                        target,
                        backup,
                        had_backup,
                    },
                ))
            })
            .collect();
        let pending = PendingUpdate::AppDir {
            version: version.to_owned(),
            app_root: app_root.to_path_buf(),
            backup_dir: backup_dir.clone(),
            stage_dir: stage_dir.to_path_buf(),
            items: entries.iter().map(|(_, item)| item.clone()).collect(),
            at: (self.now_ms)(),
            database_backup: None,
        };
        write_pending(&self.data_dir, &pending)?;
        let mut done: Vec<(PendingAppItem, bool, bool)> = Vec::new();
        let mut failure: Option<io::Error> = None;
        for (source, item) in &entries {
            done.push((item.clone(), false, false));
            if item.had_backup {
                if let Some(parent) = item.backup.parent()
                    && let Err(error) = fs::create_dir_all(parent)
                {
                    failure = Some(error);
                    break;
                }
                if let Err(error) = fs::rename(&item.target, &item.backup) {
                    failure = Some(error);
                    break;
                }
                if let Some(last) = done.last_mut() {
                    last.1 = true;
                }
            }
            if let Err(error) = fs::rename(source, &item.target) {
                failure = Some(error);
                break;
            }
            if let Some(last) = done.last_mut() {
                last.2 = true;
            }
        }
        if failure.is_some() {
            for (item, backed_up, installed) in done.iter().rev() {
                if *installed {
                    let _ = remove_path(&item.target);
                }
                if *backed_up {
                    let _ = fs::rename(&item.backup, &item.target);
                }
            }
            clear_pending_and(&self.data_dir, || {
                let _ = remove_path(&backup_dir);
                let _ = remove_path(stage_dir);
            });
            return Err(UpdateError::new("The update could not be applied."));
        }
        let _ = remove_path(stage_dir);
        Ok(())
    }
}
