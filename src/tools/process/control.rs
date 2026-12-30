use super::*;

impl ProcessRegistry {
    fn stdin_for(&self, id: &str) -> Result<(Arc<Entry>, ChildStdin), String> {
        let entry = self.resolve(id)?;
        let state = entry
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !state.running {
            let code = state
                .exit_code
                .map(|code| format!(" (exit code {code})"))
                .unwrap_or_default();
            return Err(format!("process {} is not running{code}", entry.id));
        }
        drop(state);
        let mut guard = entry
            .stdin
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let closed = *entry
            .stdin_closed
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match guard.take() {
            Some(stdin) if !closed => Ok((entry.clone(), stdin)),
            _ => Err(format!("process {} stdin is not available", entry.id)),
        }
    }

    pub fn write(&self, id: &str, data: &str) -> Result<ProcessInfo, String> {
        let (entry, mut stdin) = self.stdin_for(id)?;
        let result = stdin
            .write_all(data.as_bytes())
            .map_err(|error| error.to_string());
        let mut guard = entry
            .stdin
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = Some(stdin);
        result?;
        Ok(entry.info())
    }

    pub fn submit(&self, id: &str, data: &str) -> Result<ProcessInfo, String> {
        self.write(id, &format!("{data}\n"))
    }

    pub fn close(&self, id: &str) -> Result<ProcessInfo, String> {
        let entry = self.resolve(id)?;
        let state_running = entry.is_running();
        if !state_running {
            let info = entry.info();
            let code = info
                .exit_code
                .map(|code| format!(" (exit code {code})"))
                .unwrap_or_default();
            return Err(format!("process {} is not running{code}", entry.id));
        }
        let mut guard = entry
            .stdin
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let closed = *entry
            .stdin_closed
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.is_none() || closed {
            return Err(format!("process {} stdin is not available", entry.id));
        }
        guard.take();
        *entry
            .stdin_closed
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = true;
        drop(guard);
        Ok(entry.info())
    }

    async fn terminate(&self, entry: &Arc<Entry>) {
        {
            let mut state = entry
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state.terminated = true;
        }
        let Some(pid) = entry.pid else {
            return;
        };
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let mut kill = tokio::process::Command::new("taskkill");
            kill.args(["/pid", &pid.to_string(), "/t", "/f"])
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            kill.as_std_mut().creation_flags(0x0800_0000);
            let _ = tokio::time::timeout(Duration::from_secs(5), kill.status()).await;
        }
        #[cfg(not(windows))]
        {
            let _ = tokio::process::Command::new("kill")
                .args(["-TERM", &pid.to_string()])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .await;
            tokio::time::sleep(Duration::from_millis(2_000)).await;
            if entry.is_running() {
                let _ = tokio::process::Command::new("kill")
                    .args(["-KILL", &pid.to_string()])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .await;
            }
        }
    }

    async fn wait_for_exit(entry: &Arc<Entry>, timeout_ms: u64) {
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        while entry.is_running() && Instant::now() < deadline {
            let remaining = deadline.saturating_duration_since(Instant::now());
            tokio::time::sleep(remaining.min(Duration::from_millis(20))).await;
        }
    }

    pub async fn kill(&self, id: &str) -> Result<ProcessInfo, String> {
        let entry = self.resolve(id)?;
        if !entry.is_running() {
            return Ok(entry.info());
        }
        self.terminate(&entry).await;
        Self::wait_for_exit(&entry, 3_000).await;
        let mut info = entry.info();
        if info.running {
            info.kill_incomplete = true;
        }
        Ok(info)
    }

    pub async fn kill_all(&self) {
        let running: Vec<Arc<Entry>> = {
            let entries = self.entries();
            entries
                .iter()
                .filter(|entry| entry.is_running())
                .cloned()
                .collect()
        };
        for entry in running {
            self.terminate(&entry).await;
        }
    }

    pub async fn shutdown(&self, timeout_ms: u64) {
        self.kill_all().await;
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        while Instant::now() < deadline {
            let any_running = {
                let entries = self.entries();
                entries.iter().any(|entry| entry.is_running())
            };
            if !any_running {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
}
