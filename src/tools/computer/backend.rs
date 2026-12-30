use std::sync::Arc;
use std::time::Duration;

use super::schema::MouseButton;

pub const MAX_SCROLL_NOTCHES: i64 = 20;
pub const WHEEL_DELTA: i32 = 120;
pub const COMPUTER_UNAVAILABLE_MESSAGE: &str = "computer use requires a local Windows desktop session; it is not available in Docker, remote or headless environments";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScreenCapture {
    pub width: usize,
    pub height: usize,
    pub bgra: Vec<u8>,
}

/// Win32 input and capture behind an interface so tests never touch the real desktop.
pub trait ComputerBackend: Send + Sync {
    fn platform(&self) -> &str;
    fn available(&self) -> bool;
    fn screen_size(&self) -> Result<(i32, i32), String>;
    fn cursor_position(&self) -> Result<(i32, i32), String>;
    fn move_to(&self, x: i32, y: i32) -> Result<(), String>;
    fn button(&self, button: MouseButton, down: bool) -> Result<(), String>;
    fn wheel(&self, delta_x: i32, delta_y: i32) -> Result<(), String>;
    fn key(&self, vk: u16, down: bool, extended: bool) -> Result<(), String>;
    fn unicode(&self, code_unit: u16, down: bool) -> Result<(), String>;
    fn text(&self, text: &str) -> Result<(), String>;
    fn capture_screen(&self) -> Result<ScreenCapture, String>;
    fn foreground_window(&self) -> Option<u64>;
    fn focus_window(&self, handle: u64) -> bool;
    fn modifiers_held(&self) -> bool {
        false
    }
    fn paste(&self, _window: u64) -> Result<(), String> {
        Err("this computer cannot paste".to_owned())
    }
}

/// Gives the foreground back to a captured window, retrying until Windows settles it.
pub async fn restore_foreground_window(backend: &dyn ComputerBackend, handle: u64) -> bool {
    for _ in 0..20 {
        if backend.focus_window(handle) {
            tokio::time::sleep(Duration::from_millis(40)).await;
            if backend.foreground_window() == Some(handle) {
                return true;
            }
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    backend.foreground_window() == Some(handle)
}

/// Clamps wheel notches to one call's limit; keeps the sign and whole notches.
pub fn clamp_scroll_notches(notches: i64) -> i64 {
    notches.clamp(-MAX_SCROLL_NOTCHES, MAX_SCROLL_NOTCHES)
}

pub fn wheel_data(notches: i64) -> i32 {
    clamp_scroll_notches(notches) as i32 * WHEEL_DELTA
}

/// Normalized absolute mouse coordinate (0..65535) over the primary screen.
pub fn absolute_coordinate(value: i32, dimension: i32) -> i32 {
    if dimension <= 1 {
        return 0;
    }
    let clamped = value.clamp(0, dimension - 1) as f64;
    ((clamped * 65535.0) / f64::from(dimension - 1)).round() as i32
}

pub fn mouse_absolute(x: i32, y: i32, width: i32, height: i32) -> (i32, i32) {
    (
        absolute_coordinate(x, width),
        absolute_coordinate(y, height),
    )
}

pub struct UnavailableBackend {
    platform: String,
}

impl UnavailableBackend {
    pub fn new(platform: impl Into<String>) -> Self {
        UnavailableBackend {
            platform: platform.into(),
        }
    }

    fn fail<T>(&self) -> Result<T, String> {
        Err(COMPUTER_UNAVAILABLE_MESSAGE.to_owned())
    }
}

impl ComputerBackend for UnavailableBackend {
    fn platform(&self) -> &str {
        &self.platform
    }

    fn available(&self) -> bool {
        false
    }

    fn screen_size(&self) -> Result<(i32, i32), String> {
        self.fail()
    }

    fn cursor_position(&self) -> Result<(i32, i32), String> {
        self.fail()
    }

    fn move_to(&self, _x: i32, _y: i32) -> Result<(), String> {
        self.fail()
    }

    fn button(&self, _button: MouseButton, _down: bool) -> Result<(), String> {
        self.fail()
    }

    fn wheel(&self, _delta_x: i32, _delta_y: i32) -> Result<(), String> {
        self.fail()
    }

    fn key(&self, _vk: u16, _down: bool, _extended: bool) -> Result<(), String> {
        self.fail()
    }

    fn unicode(&self, _code_unit: u16, _down: bool) -> Result<(), String> {
        self.fail()
    }

    fn text(&self, _text: &str) -> Result<(), String> {
        self.fail()
    }

    fn capture_screen(&self) -> Result<ScreenCapture, String> {
        self.fail()
    }

    fn foreground_window(&self) -> Option<u64> {
        None
    }

    fn focus_window(&self, _handle: u64) -> bool {
        false
    }
}

pub fn create_default_backend() -> Arc<dyn ComputerBackend> {
    #[cfg(windows)]
    {
        Arc::new(super::windows::WindowsBackend::new())
    }
    #[cfg(not(windows))]
    {
        Arc::new(UnavailableBackend::new(std::env::consts::OS))
    }
}
