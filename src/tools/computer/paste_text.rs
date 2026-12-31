//! Pastes a text into a window with a borrowed clipboard.
use std::path::Path;
use std::process::Stdio;
use std::time::{Duration, Instant};

use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;

use super::backend::ComputerBackend;
use super::clipboard_loan::{LOAN_COMMAND, LoanRequest};

const SAVE_TIMEOUT: Duration = Duration::from_secs(2);
const MODIFIER_WAIT: Duration = Duration::from_millis(1_500);
/// What a program gets to take the text before it is asked again, and then given up on.
const TAKE_MS: u64 = 2_000;
const PASTE_ATTEMPTS: usize = 2;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

static ONE_LOAN: Mutex<()> = Mutex::const_new(());

/// The clipboard with what the person had already saved; dropping it gives the clipboard back.
pub struct ClipboardLoan {
    requests: ChildStdin,
    answers: Lines<BufReader<ChildStdout>>,
}

impl ClipboardLoan {
    /// Saves the whole clipboard, or fails without touching it when that is not possible.
    pub async fn borrow(server: &Path) -> Result<Self, String> {
        let unsaved = || "the clipboard could not be saved, so it was not used".to_owned();
        let turn = ONE_LOAN.lock().await;
        let mut child = Command::new(server)
            .arg(LOAN_COMMAND)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|_| unsaved())?;
        let (Some(requests), Some(answers)) = (child.stdin.take(), child.stdout.take()) else {
            return Err(unsaved());
        };
        let mut loan = ClipboardLoan {
            requests,
            answers: BufReader::new(answers).lines(),
        };
        if !matches!(
            tokio::time::timeout(SAVE_TIMEOUT, loan.answer()).await,
            Ok(true)
        ) {
            // Nothing was changed yet, and killing it frees a clipboard stuck on a hung program.
            let _ = child.kill().await;
            return Err(unsaved());
        }
        tokio::spawn(async move {
            let _turn = turn;
            if child.wait().await.is_ok_and(|status| !status.success()) {
                crate::log_warn!("[dictation] could not put the clipboard back");
            }
        });
        Ok(loan)
    }

    pub async fn put(&mut self, text: &str) -> bool {
        self.ask(&LoanRequest::Text(text.to_owned())).await && self.answer().await
    }

    /// Hands the text to whoever reads the clipboard from now on; the answer tells if anyone did.
    pub async fn offer(&mut self, within_ms: u64) -> bool {
        self.ask(&LoanRequest::ReadWithinMs(within_ms)).await
    }

    pub async fn answer(&mut self) -> bool {
        matches!(self.answers.next_line().await, Ok(Some(line)) if line == "true")
    }

    async fn ask(&mut self, request: &LoanRequest) -> bool {
        let Ok(mut line) = serde_json::to_string(request) else {
            return false;
        };
        line.push('\n');
        self.requests.write_all(line.as_bytes()).await.is_ok()
    }
}

/// Pastes `text` into `window`; fails unless the window took it.
pub async fn paste_text(
    backend: &dyn ComputerBackend,
    text: &str,
    window: u64,
    aborted: &(dyn Fn() -> Result<(), String> + Send + Sync),
) -> Result<(), String> {
    let server = std::env::current_exe().map_err(|error| error.to_string())?;
    let mut loan = ClipboardLoan::borrow(&server).await?;
    let held = Instant::now();
    while backend.modifiers_held() {
        aborted()?;
        if held.elapsed() > MODIFIER_WAIT {
            return Err("a modifier key is still down".to_owned());
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let ready = loan.put(text).await;
    aborted()?;
    if !ready {
        return Err("the clipboard changed or is busy".to_owned());
    }
    for _ in 0..PASTE_ATTEMPTS {
        aborted()?;
        if backend.foreground_window() != Some(window) {
            return Err("the target window lost focus before pasting".to_owned());
        }
        let offered = loan.offer(TAKE_MS).await;
        backend.paste(window)?;
        if offered && loan.answer().await {
            return Ok(());
        }
    }
    Err("the target window did not take the text".to_owned())
}
