//! Desktop control for a local Windows session: input, capture and clipboard.

pub mod actions;
pub mod audit;
pub mod backend;
#[cfg(windows)]
pub mod clipboard;
#[cfg(windows)]
mod clipboard_loan;
mod drag;
pub mod keys;
pub mod parameters;
#[cfg(windows)]
mod paste_text;
pub mod png;
pub mod schema;
pub mod tool;
pub mod type_text;
#[cfg(windows)]
pub mod windows;

pub use actions::{assert_computer_available, run_action, save_screenshot};
pub use audit::audit_args;
pub use backend::{
    COMPUTER_UNAVAILABLE_MESSAGE, ComputerBackend, MAX_SCROLL_NOTCHES, ScreenCapture,
    UnavailableBackend, WHEEL_DELTA, absolute_coordinate, clamp_scroll_notches,
    create_default_backend, mouse_absolute, restore_foreground_window, wheel_data,
};
#[cfg(windows)]
pub use clipboard_loan::{LOAN_COMMAND, lend_clipboard};
pub use keys::{KEY_NAMES, KeyStroke, ParsedKeyCombo, parse_key_combo};
pub use parameters::parameters_schema;
#[cfg(windows)]
pub use paste_text::{ClipboardLoan, paste_text};
pub use png::{crc32, encode_png_bgra};
pub use schema::{
    Action, ClickAction, DEFAULT_DRAG_MS, DEFAULT_WAIT_MS, DOUBLE_CLICK_GAP_MS, DRAG_STEP_MS,
    DragAction, MAX_ACTIONS, MAX_TYPE_CHARS, MAX_WAIT_MS, MouseButton, Point, ScrollAction,
    parse_input,
};
pub use tool::{COMPUTER_DESCRIPTION, ComputerController, ComputerStatus, ComputerTool};
pub use type_text::type_text;
#[cfg(windows)]
pub use windows::WindowsBackend;
