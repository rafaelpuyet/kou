use super::backend::{ComputerBackend, ScreenCapture, WHEEL_DELTA, mouse_absolute};
use super::schema::MouseButton;
use std::ffi::c_void;
use std::sync::OnceLock;
use windows::Win32::Foundation::{
    BOOL, GetLastError, HWND, LPARAM, POINT, SetLastError, WIN32_ERROR, WPARAM,
};
use windows::Win32::Graphics::Gdi::{
    BITMAPINFO, BITMAPINFOHEADER, BitBlt, CreateCompatibleBitmap, CreateCompatibleDC,
    DIB_RGB_COLORS, DeleteDC, DeleteObject, GetDC, GetDIBits, HGDIOBJ, ReleaseDC, SRCCOPY,
    SelectObject,
};
use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBD_EVENT_FLAGS, KEYBDINPUT,
    KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MOUSE_EVENT_FLAGS,
    MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
    MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN,
    MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_WHEEL, MOUSEINPUT, SendInput, VIRTUAL_KEY, VK_CONTROL,
    VK_LWIN, VK_MENU, VK_RWIN, VK_SHIFT, keybd_event,
};
use windows::Win32::UI::WindowsAndMessaging::{
    BringWindowToTop, GetClassNameW, GetCursorPos, GetForegroundWindow, GetSystemMetrics,
    GetWindowThreadProcessId, IsIconic, IsWindow, PostMessageW, SM_CXSCREEN, SM_CYSCREEN,
    SW_RESTORE, SetForegroundWindow, ShowWindow, SwitchToThisWindow, WM_SYSCOMMAND,
};
const CONSOLE_PASTE: usize = 0xfff1;
const SHIFT_INSERT_CLASSES: [&str; 2] = ["mintty", "PuTTY"];
const MODIFIER_KEYS: [VIRTUAL_KEY; 5] = [VK_SHIFT, VK_CONTROL, VK_MENU, VK_LWIN, VK_RWIN];
#[cfg(windows)]
#[link(name = "user32")]
unsafe extern "system" {
    fn SetProcessDpiAwarenessContext(value: isize) -> i32;
    fn SetProcessDPIAware() -> i32;
}
fn ensure_dpi_awareness() {
    static ONCE: OnceLock<()> = OnceLock::new();
    ONCE.get_or_init(|| unsafe {
        // Per-monitor v2 keeps capture, metrics and input in physical pixels.
        if SetProcessDpiAwarenessContext(-4) == 0 {
            SetProcessDPIAware();
        }
    });
}
fn hwnd(handle: u64) -> HWND {
    HWND(handle as usize as *mut c_void)
}
fn handle_of(window: HWND) -> u64 {
    window.0 as usize as u64
}
fn signed_u32(value: i32) -> u32 {
    value as u32
}
pub struct WindowsBackend;
impl WindowsBackend {
    pub fn new() -> Self {
        ensure_dpi_awareness();
        WindowsBackend
    }
    fn send_mouse(
        &self,
        dx: i32,
        dy: i32,
        mouse_data: u32,
        flags: MOUSE_EVENT_FLAGS,
    ) -> Result<(), String> {
        let input = INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx,
                    dy,
                    mouseData: mouse_data,
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        let sent = unsafe { SendInput(&[input], size_of::<INPUT>() as i32) };
        if sent != 1 {
            return Err("computer: SendInput failed for mouse input".to_owned());
        }
        Ok(())
    }

    fn send_key(&self, vk: u16, scan: u16, flags: KEYBD_EVENT_FLAGS) -> Result<(), String> {
        let input = INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(vk),
                    wScan: scan,
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        let sent = unsafe { SendInput(&[input], size_of::<INPUT>() as i32) };
        if sent != 1 {
            return Err("computer: SendInput failed for keyboard input".to_owned());
        }
        Ok(())
    }

    fn button_flags(button: MouseButton) -> (MOUSE_EVENT_FLAGS, MOUSE_EVENT_FLAGS) {
        match button {
            MouseButton::Left => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
            MouseButton::Right => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
            MouseButton::Middle => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
        }
    }
}

impl Default for WindowsBackend {
    fn default() -> Self {
        WindowsBackend::new()
    }
}

impl ComputerBackend for WindowsBackend {
    fn platform(&self) -> &str {
        "win32"
    }

    fn available(&self) -> bool {
        let screen_dc = unsafe { GetDC(None) };
        if screen_dc.0.is_null() {
            return false;
        }
        unsafe { ReleaseDC(None, screen_dc) };
        let width = unsafe { GetSystemMetrics(SM_CXSCREEN) };
        let height = unsafe { GetSystemMetrics(SM_CYSCREEN) };
        width > 0 && height > 0
    }

    fn screen_size(&self) -> Result<(i32, i32), String> {
        Ok(unsafe { (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)) })
    }

    fn cursor_position(&self) -> Result<(i32, i32), String> {
        let mut point = POINT::default();
        unsafe { GetCursorPos(&mut point) }
            .map_err(|_| "computer: could not read the cursor position".to_owned())?;
        Ok((point.x, point.y))
    }

    fn move_to(&self, x: i32, y: i32) -> Result<(), String> {
        let (width, height) = self.screen_size()?;
        let (dx, dy) = mouse_absolute(x, y, width, height);
        self.send_mouse(dx, dy, 0, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE)
    }

    fn button(&self, button: MouseButton, down: bool) -> Result<(), String> {
        let (down_flag, up_flag) = Self::button_flags(button);
        self.send_mouse(0, 0, 0, if down { down_flag } else { up_flag })
    }

    fn wheel(&self, delta_x: i32, delta_y: i32) -> Result<(), String> {
        for _ in 0..delta_y.abs() {
            let data = if delta_y > 0 {
                WHEEL_DELTA
            } else {
                -WHEEL_DELTA
            };
            self.send_mouse(0, 0, signed_u32(data), MOUSEEVENTF_WHEEL)?;
        }
        for _ in 0..delta_x.abs() {
            let data = if delta_x > 0 {
                WHEEL_DELTA
            } else {
                -WHEEL_DELTA
            };
            self.send_mouse(0, 0, signed_u32(data), MOUSEEVENTF_HWHEEL)?;
        }
        Ok(())
    }

    fn key(&self, vk: u16, down: bool, extended: bool) -> Result<(), String> {
        let mut flags = if down {
            KEYBD_EVENT_FLAGS(0)
        } else {
            KEYEVENTF_KEYUP
        };
        if extended {
            flags |= KEYEVENTF_EXTENDEDKEY;
        }
        self.send_key(vk, 0, flags)
    }

    fn unicode(&self, code_unit: u16, down: bool) -> Result<(), String> {
        let flags = KEYEVENTF_UNICODE
            | if down {
                KEYBD_EVENT_FLAGS(0)
            } else {
                KEYEVENTF_KEYUP
            };
        self.send_key(0, code_unit, flags)
    }

    fn text(&self, text: &str) -> Result<(), String> {
        let normalized = text.replace("\r\n", "\n");
        let units: Vec<u16> = normalized
            .encode_utf16()
            .map(|unit| if unit == 0x0a { 0x0d } else { unit })
            .collect();
        for slice in units.chunks(2048) {
            let mut inputs = Vec::with_capacity(slice.len() * 2);
            for unit in slice {
                for flags in [KEYEVENTF_UNICODE, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP] {
                    inputs.push(INPUT {
                        r#type: INPUT_KEYBOARD,
                        Anonymous: INPUT_0 {
                            ki: KEYBDINPUT {
                                wVk: VIRTUAL_KEY(0),
                                wScan: *unit,
                                dwFlags: flags,
                                time: 0,
                                dwExtraInfo: 0,
                            },
                        },
                    });
                }
            }
            unsafe { SetLastError(WIN32_ERROR(0)) };
            let sent = unsafe { SendInput(&inputs, size_of::<INPUT>() as i32) };
            if sent as usize != inputs.len() {
                let code = unsafe { GetLastError() }.0;
                let reason = if code != 0 {
                    format!("Windows error {code}")
                } else {
                    "the target window may be running as administrator".to_owned()
                };
                let progress = if sent > 0 {
                    format!("; {sent}/{} events sent", inputs.len())
                } else {
                    String::new()
                };
                return Err(format!(
                    "computer: SendInput failed for keyboard input ({reason}{progress})"
                ));
            }
        }
        Ok(())
    }

    fn capture_screen(&self) -> Result<ScreenCapture, String> {
        let width = unsafe { GetSystemMetrics(SM_CXSCREEN) };
        let height = unsafe { GetSystemMetrics(SM_CYSCREEN) };
        if width <= 0 || height <= 0 {
            return Err("computer: no primary screen is available".to_owned());
        }
        let screen_dc = unsafe { GetDC(None) };
        if screen_dc.0.is_null() {
            return Err("computer: could not access the desktop display".to_owned());
        }
        let memory_dc = unsafe { CreateCompatibleDC(screen_dc) };
        let bitmap = unsafe { CreateCompatibleBitmap(screen_dc, width, height) };
        if memory_dc.0.is_null() || bitmap.0.is_null() {
            if !bitmap.0.is_null() {
                unsafe {
                    let _ = DeleteObject(HGDIOBJ(bitmap.0));
                }
            }
            if !memory_dc.0.is_null() {
                unsafe {
                    let _ = DeleteDC(memory_dc);
                }
            }
            unsafe { ReleaseDC(None, screen_dc) };
            return Err("computer: could not allocate a screen capture surface".to_owned());
        }
        let previous = unsafe { SelectObject(memory_dc, HGDIOBJ(bitmap.0)) };
        let mut selected = true;
        let result = (|| {
            unsafe { BitBlt(memory_dc, 0, 0, width, height, screen_dc, 0, 0, SRCCOPY) }
                .map_err(|_| "computer: screen capture failed (BitBlt)".to_owned())?;
            unsafe { SelectObject(memory_dc, previous) };
            selected = false;
            let mut info = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: 40,
                    biWidth: width,
                    biHeight: -height,
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: 0,
                    biSizeImage: 0,
                    biXPelsPerMeter: 0,
                    biYPelsPerMeter: 0,
                    biClrUsed: 0,
                    biClrImportant: 0,
                },
                ..Default::default()
            };
            let mut bits = vec![0u8; width as usize * height as usize * 4];
            let lines = unsafe {
                GetDIBits(
                    screen_dc,
                    bitmap,
                    0,
                    height as u32,
                    Some(bits.as_mut_ptr() as *mut c_void),
                    &mut info,
                    DIB_RGB_COLORS,
                )
            };
            if lines != height {
                return Err("computer: screen capture failed (GetDIBits)".to_owned());
            }
            Ok(ScreenCapture {
                width: width as usize,
                height: height as usize,
                bgra: bits,
            })
        })();
        if selected {
            unsafe { SelectObject(memory_dc, previous) };
        }
        unsafe {
            let _ = DeleteObject(HGDIOBJ(bitmap.0));
            let _ = DeleteDC(memory_dc);
            ReleaseDC(None, screen_dc);
        }
        result
    }

    fn foreground_window(&self) -> Option<u64> {
        let handle = unsafe { GetForegroundWindow() };
        (!handle.0.is_null()).then(|| handle_of(handle))
    }

    fn focus_window(&self, handle: u64) -> bool {
        if handle == 0 {
            return false;
        }
        let window = hwnd(handle);
        unsafe {
            if !IsWindow(window).as_bool() || handle_of(GetForegroundWindow()) == handle {
                return IsWindow(window).as_bool();
            }
            if IsIconic(window).as_bool() {
                let _ = ShowWindow(window, SW_RESTORE);
            }
            // A background process cannot take the foreground on its own; a harmless Alt tap
            // lifts the lock so SetForegroundWindow accepts the target.
            keybd_event(VK_MENU.0 as u8, 0, KEYBD_EVENT_FLAGS(0), 0);
            keybd_event(VK_MENU.0 as u8, 0, KEYEVENTF_KEYUP, 0);
            let _ = SetForegroundWindow(window);
            if handle_of(GetForegroundWindow()) == handle {
                return true;
            }
            let current = GetCurrentThreadId();
            let foreground = GetForegroundWindow();
            let foreground_thread = if !foreground.0.is_null() {
                GetWindowThreadProcessId(foreground, None)
            } else {
                0
            };
            if foreground_thread != 0 && foreground_thread != current {
                let _ = AttachThreadInput(current, foreground_thread, BOOL(1));
                let _ = BringWindowToTop(window);
                let _ = SetForegroundWindow(window);
                let _ = AttachThreadInput(current, foreground_thread, BOOL(0));
            }
            if handle_of(GetForegroundWindow()) == handle {
                return true;
            }
            SwitchToThisWindow(window, BOOL(1));
            handle_of(GetForegroundWindow()) == handle
        }
    }

    fn modifiers_held(&self) -> bool {
        MODIFIER_KEYS
            .iter()
            .any(|key| unsafe { GetAsyncKeyState(i32::from(key.0)) } < 0)
    }

    fn paste(&self, window: u64) -> Result<(), String> {
        let target = hwnd(window);
        let mut buffer = [0u16; 128];
        let length = unsafe { GetClassNameW(target, &mut buffer) };
        let name = if length > 0 {
            String::from_utf16_lossy(&buffer[..length as usize])
        } else {
            String::new()
        };
        if name == "ConsoleWindowClass" {
            return unsafe {
                PostMessageW(target, WM_SYSCOMMAND, WPARAM(CONSOLE_PASTE), LPARAM(0))
            }
            .map_err(|_| {
                "SendInput failed for keyboard input: the console does not accept messages from Kou"
                    .to_owned()
            });
        }
        let (held, pressed, pressed_extended) = if SHIFT_INSERT_CLASSES.contains(&name.as_str()) {
            (VK_SHIFT.0, 0x2d, true)
        } else {
            (VK_CONTROL.0, 0x56, false)
        };
        self.key(held, true, false)?;
        let result = (|| {
            self.key(pressed, true, pressed_extended)?;
            self.key(pressed, false, pressed_extended)
        })();
        let released = self.key(held, false, false);
        result.and(released)
    }
}
