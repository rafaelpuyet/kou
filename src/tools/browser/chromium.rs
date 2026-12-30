use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use chromiumoxide::Browser;
use futures_util::StreamExt;
use tokio::process::Child;
use tokio::task::JoinHandle;

use super::backend::{BoxFuture, BrowserDriver, DriverResult, PageDriver};
use super::chromium_page::ChromiumPage;
use super::launch::{BrowserKind, BrowserLaunchOptions, browser_launch_args, host_platform};
use super::launch_resolve::{
    free_port, resolve_browser_executable, stop_process_tree, wait_for_cdp,
};

pub struct ChromiumBrowserInner {
    browser: tokio::sync::Mutex<Option<Browser>>,
    child: tokio::sync::Mutex<Option<Child>>,
    handler: std::sync::Mutex<Option<JoinHandle<()>>>,
    managed: bool,
    connected: AtomicBool,
    kind: Option<BrowserKind>,
    version: Option<String>,
}

#[derive(Clone)]
pub struct ChromiumBrowser {
    inner: Arc<ChromiumBrowserInner>,
}

fn current_env() -> HashMap<String, String> {
    std::env::vars().collect()
}

async fn fetch_ws_url(endpoint: &str) -> Result<String, String> {
    if endpoint.starts_with("ws://") || endpoint.starts_with("wss://") {
        return Ok(endpoint.to_owned());
    }
    let trimmed = endpoint.trim_end_matches('/');
    let url = if trimmed.ends_with("/json/version") {
        trimmed.to_owned()
    } else {
        format!("{trimmed}/json/version")
    };
    let response = reqwest::Client::new()
        .get(&url)
        .send()
        .await
        .map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        return Err(format!("CDP endpoint answered {}", response.status()));
    }
    let value: serde_json::Value = response.json().await.map_err(|error| error.to_string())?;
    value
        .get("webSocketDebuggerUrl")
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| "CDP endpoint did not report a websocket URL".to_owned())
}

fn parse_version(product: &str) -> Option<String> {
    let version = product
        .split_once('/')
        .map(|(_, version)| version.trim())
        .unwrap_or(product.trim());
    (!version.is_empty()).then(|| version.to_owned())
}

async fn connect_inner(
    endpoint: &str,
    kind: Option<BrowserKind>,
    mut child: Option<Child>,
    managed: bool,
) -> DriverResult<Arc<dyn BrowserDriver>> {
    let ws_url = match fetch_ws_url(endpoint).await {
        Ok(url) => url,
        Err(error) => {
            if let Some(mut process) = child.take() {
                stop_process_tree(&mut process).await;
            }
            return Err(error);
        }
    };
    let connected = match Browser::connect(ws_url).await {
        Ok(connected) => connected,
        Err(error) => {
            if let Some(mut process) = child.take() {
                stop_process_tree(&mut process).await;
            }
            return Err(error.to_string());
        }
    };
    let (browser, mut handler) = connected;
    let handle = tokio::spawn(async move { while let Some(_event) = handler.next().await {} });
    let version = browser
        .version()
        .await
        .ok()
        .and_then(|value| parse_version(&value.product));
    let inner = ChromiumBrowserInner {
        browser: tokio::sync::Mutex::new(Some(browser)),
        child: tokio::sync::Mutex::new(child),
        handler: std::sync::Mutex::new(Some(handle)),
        managed,
        connected: AtomicBool::new(true),
        kind,
        version,
    };
    Ok(Arc::new(ChromiumBrowser {
        inner: Arc::new(inner),
    }))
}

pub async fn launch_managed(opts: &BrowserLaunchOptions) -> DriverResult<Arc<dyn BrowserDriver>> {
    let env = current_env();
    let sentinel = Path::new("__no_bundled_chromium__");
    let resolved = resolve_browser_executable(opts, sentinel, &env, host_platform())?;
    std::fs::create_dir_all(&opts.profile_dir).map_err(|error| error.to_string())?;
    let port = free_port().map_err(|error| error.to_string())?;
    let args = browser_launch_args(port, &opts.profile_dir, &opts.args);
    let mut command = tokio::process::Command::new(&resolved.executable_path);
    command
        .args(&args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command.spawn().map_err(|error| error.to_string())?;
    let endpoint = format!("http://127.0.0.1:{port}");
    if let Err(error) = wait_for_cdp(&endpoint, &mut child, 20_000).await {
        stop_process_tree(&mut child).await;
        return Err(error);
    }
    connect_inner(&endpoint, Some(resolved.kind), Some(child), true).await
}

pub async fn connect_cdp(endpoint: &str) -> DriverResult<Arc<dyn BrowserDriver>> {
    connect_inner(endpoint, None, None, false).await
}

impl BrowserDriver for ChromiumBrowser {
    fn new_page(&self) -> BoxFuture<'_, DriverResult<Arc<dyn PageDriver>>> {
        Box::pin(async move {
            let page = {
                let guard = self.inner.browser.lock().await;
                let browser = guard
                    .as_ref()
                    .ok_or_else(|| "browser is not connected".to_owned())?;
                browser
                    .new_page("about:blank")
                    .await
                    .map_err(|error| error.to_string())?
            };
            let page =
                ChromiumPage::create(page, self.inner.kind, self.inner.version.clone()).await?;
            Ok(page as Arc<dyn PageDriver>)
        })
    }

    fn pages(&self) -> BoxFuture<'_, Vec<Arc<dyn PageDriver>>> {
        Box::pin(async move {
            let guard = self.inner.browser.lock().await;
            let Some(browser) = guard.as_ref() else {
                return Vec::new();
            };
            let Ok(pages) = browser.pages().await else {
                return Vec::new();
            };
            pages
                .into_iter()
                .map(|page| {
                    Arc::new(ChromiumPage::existing(
                        page,
                        self.inner.kind,
                        self.inner.version.clone(),
                    )) as Arc<dyn PageDriver>
                })
                .collect()
        })
    }

    fn is_connected(&self) -> bool {
        self.inner.connected.load(Ordering::SeqCst)
    }

    fn close(&self) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            self.inner.connected.store(false, Ordering::SeqCst);
            if self.inner.managed {
                if let Some(mut browser) = self.inner.browser.lock().await.take() {
                    let _ = browser.close().await;
                }
                if let Some(mut child) = self.inner.child.lock().await.take() {
                    stop_process_tree(&mut child).await;
                }
            } else if let Some(browser) = self.inner.browser.lock().await.take() {
                drop(browser);
            }
            let handle = self
                .inner
                .handler
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .take();
            if let Some(handle) = handle {
                handle.abort();
            }
        })
    }
}
