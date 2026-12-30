//! Lends the clipboard for one paste from a process of its own: another program can hang a
//! clipboard read, and the person's content comes back even if the server stops meanwhile.
use std::io::{BufRead, Write};
use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use super::clipboard::{
    Busy, clipboard_is_free, offer_clipboard_text, put_clipboard_text, restore_clipboard,
    save_clipboard, serve_clipboard_text,
};

pub const LOAN_COMMAND: &str = "clipboard-loan";
const RETRY: Duration = Duration::from_millis(20);
const ATTEMPTS: usize = 25;
const RESTORE_ATTEMPTS: usize = 250;
const SERVE: Duration = Duration::from_millis(5);
/// Programs that watch the clipboard open it on every change, and a paste meanwhile does nothing.
const QUIET: Duration = Duration::from_millis(60);
const QUIET_LIMIT: Duration = Duration::from_millis(600);
/// Some programs read the clipboard several times for one paste.
const TARGET_READ: Duration = Duration::from_secs(3);

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LoanRequest {
    Text(String),
    ReadWithinMs(u64),
}

fn when_free<T>(attempts: usize, run: impl Fn() -> Result<T, Busy>) -> Option<T> {
    for _ in 0..attempts {
        if let Ok(result) = run() {
            return Some(result);
        }
        std::thread::sleep(RETRY);
    }
    None
}

fn serve_for(time: Duration, enough: impl Fn(bool) -> bool) -> bool {
    let limit = Instant::now() + time;
    loop {
        let read = serve_clipboard_text();
        if enough(read) || Instant::now() >= limit {
            return read;
        }
        std::thread::sleep(SERVE);
    }
}

fn wait_until_quiet() {
    let limit = Instant::now() + QUIET_LIMIT;
    let mut busy = Instant::now();
    while busy.elapsed() < QUIET && Instant::now() < limit {
        std::thread::sleep(SERVE);
        serve_clipboard_text();
        if !clipboard_is_free() {
            busy = Instant::now();
        }
    }
}

fn requests(input: impl BufRead + Send + 'static) -> Receiver<LoanRequest> {
    let (sender, receiver) = channel();
    std::thread::spawn(move || {
        for line in input.lines() {
            let Some(request) = line.ok().and_then(|line| serde_json::from_str(&line).ok()) else {
                return;
            };
            if sender.send(request).is_err() {
                return;
            }
        }
    });
    receiver
}

/// `None` once the server closed the loan or is gone.
fn next_request(requests: &Receiver<LoanRequest>) -> Option<LoanRequest> {
    loop {
        match requests.recv_timeout(SERVE) {
            Ok(request) => return Some(request),
            Err(RecvTimeoutError::Disconnected) => return None,
            Err(RecvTimeoutError::Timeout) => {
                serve_clipboard_text();
            }
        }
    }
}

fn answer(out: &mut impl Write, ok: bool) {
    let _ = writeln!(out, "{ok}").and_then(|()| out.flush());
}

/// The body of the loan process: takes requests until `input` closes and returns the exit code.
pub fn lend_clipboard(input: impl BufRead + Send + 'static, mut out: impl Write) -> i32 {
    let requests = requests(input);
    let saved = when_free(ATTEMPTS, save_clipboard).flatten();
    answer(&mut out, saved.is_some());
    let Some(saved) = saved else {
        return 0;
    };
    let Some(LoanRequest::Text(text)) = next_request(&requests) else {
        return 0;
    };
    if when_free(ATTEMPTS, || put_clipboard_text(&text, &saved)) != Some(true) {
        answer(&mut out, false);
        return 0;
    }
    wait_until_quiet();
    answer(&mut out, true);
    let mut offered = false;
    while let Some(request) = next_request(&requests) {
        let LoanRequest::ReadWithinMs(within) = request else {
            continue;
        };
        offered = true;
        offer_clipboard_text();
        answer(
            &mut out,
            serve_for(Duration::from_millis(within), |read| read),
        );
    }
    if offered {
        serve_for(TARGET_READ, |_| false);
    }
    let restored = when_free(RESTORE_ATTEMPTS, || restore_clipboard(&saved));
    i32::from(restored != Some(true))
}
