use std::time::{Duration, Instant};

use super::backend::ComputerBackend;

const MAX_BURST_UNITS: usize = 8;
const BURST_PAUSE_MS: u64 = 15;
const SLOW_BURST_MS: u128 = 50;

/// Types Unicode text into the focused control. Newlines become carriage returns so
/// single-line fields never trigger extra actions. With `window`, typing stops when that
/// window is no longer in front, so the rest never lands somewhere else.
pub async fn type_text(
    backend: &dyn ComputerBackend,
    text: &str,
    window: Option<u64>,
) -> Result<usize, String> {
    let normalized = text.replace("\r\n", "\n");
    let total_units: usize = normalized.encode_utf16().count();
    let chars: Vec<char> = normalized.chars().collect();
    let mut char_index = 0usize;
    let mut typed_units = 0usize;
    let mut burst = 1usize;
    while char_index < chars.len() {
        if typed_units > 0 {
            tokio::time::sleep(Duration::from_millis(BURST_PAUSE_MS)).await;
        }
        if let Some(target) = window
            && backend.foreground_window() != Some(target)
        {
            return Err(format!(
                "the target window lost focus after {typed_units} of {total_units} characters"
            ));
        }
        let started = Instant::now();
        let mut part = String::new();
        let mut part_units = 0usize;
        while char_index < chars.len() {
            let ch = chars[char_index];
            let units = ch.len_utf16();
            if !part.is_empty() && part_units + units > burst {
                break;
            }
            part.push(ch);
            part_units += units;
            char_index += 1;
            if part_units >= burst {
                break;
            }
        }
        backend.text(&part)?;
        typed_units += part_units;
        burst = if started.elapsed().as_millis() > SLOW_BURST_MS {
            1
        } else {
            MAX_BURST_UNITS
        };
    }
    Ok(total_units)
}
