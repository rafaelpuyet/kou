//! The Windows clipboard as it is lent for one paste: saved whole, replaced by a text that is only
//! handed over when a program asks for it, and put back exactly as it was.
use std::cell::{Cell, RefCell};

use windows::Win32::Foundation::{GlobalFree, HANDLE, HGLOBAL, HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::Graphics::Gdi::{GetEnhMetaFileBits, HENHMETAFILE, SetEnhMetaFileBits};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, EnumClipboardFormats, GetClipboardData,
    GetClipboardFormatNameW, GetClipboardOwner, GetClipboardSequenceNumber,
    IsClipboardFormatAvailable, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
};
use windows::Win32::System::Memory::{
    GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GWLP_WNDPROC, HWND_MESSAGE,
    IsHungAppWindow, MSG, PM_REMOVE, PeekMessageW, SetWindowLongPtrW, WINDOW_EX_STYLE,
    WINDOW_STYLE, WM_RENDERFORMAT,
};
use windows::core::{HSTRING, w};

const CF_BITMAP: u32 = 2;
const CF_METAFILEPICT: u32 = 3;
const CF_DIB: u32 = 8;
const CF_PALETTE: u32 = 9;
const CF_UNICODETEXT: u32 = 13;
const CF_ENHMETAFILE: u32 = 14;
const CF_HDROP: u32 = 15;
const CF_DIBV5: u32 = 17;
const FIRST_REGISTERED: u32 = 0xc000;
const MAX_SAVED_BYTES: usize = 256 * 1024 * 1024;
const OURS: &str = "KouDictationText";
/// Windows and clipboard managers skip content that carries these.
const PRIVACY_MARKS: [&str; 3] = [
    "ExcludeClipboardContentFromMonitorProcessing",
    "CanIncludeInClipboardHistory",
    "CanUploadToCloudClipboard",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClipboardFormat {
    pub format: u32,
    pub data: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct SavedClipboard {
    pub sequence: u32,
    pub formats: Vec<ClipboardFormat>,
}

/// Another program has the clipboard open.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Busy;

/// The text on loan. Windows asks for it when a program reads it, and that is the receipt.
/// Programs that watch the clipboard read every change at once, so before the paste nobody gets it.
struct Lent {
    window: Cell<isize>,
    content: RefCell<Vec<u8>>,
    offered: Cell<bool>,
    read: Cell<bool>,
}

thread_local! {
    static LENT: Lent = const { Lent {
        window: Cell::new(0),
        content: RefCell::new(Vec::new()),
        offered: Cell::new(false),
        read: Cell::new(false),
    } };
}

struct Opened;

impl Drop for Opened {
    fn drop(&mut self) {
        let _ = unsafe { CloseClipboard() };
    }
}

fn message_window() -> HWND {
    unsafe {
        CreateWindowExW(
            WINDOW_EX_STYLE(0),
            w!("STATIC"),
            w!(""),
            WINDOW_STYLE(0),
            0,
            0,
            0,
            0,
            HWND_MESSAGE,
            None,
            None,
            None,
        )
    }
    .unwrap_or_default()
}

fn with_clipboard<T>(owner: Option<HWND>, run: impl FnOnce() -> T) -> Result<T, Busy> {
    // Without an owner window SetClipboardData may fail.
    let window = owner.unwrap_or_else(message_window);
    let result = unsafe { OpenClipboard(window) }
        .map_err(|_| Busy)
        .map(|()| {
            let _opened = Opened;
            run()
        });
    if owner.is_none() {
        let _ = unsafe { DestroyWindow(window) };
    }
    result
}

unsafe extern "system" fn lender_proc(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if message != WM_RENDERFORMAT {
        return unsafe { DefWindowProcW(window, message, wparam, lparam) };
    }
    LENT.with(|lent| {
        if lent.offered.get() {
            lent.read
                .set(write_format(wparam.0 as u32, &lent.content.borrow()));
        }
    });
    LRESULT(0)
}

fn lender() -> HWND {
    LENT.with(|lent| {
        if lent.window.get() == 0 {
            let window = message_window();
            unsafe {
                SetWindowLongPtrW(window, GWLP_WNDPROC, lender_proc as *const () as isize);
            }
            lent.window.set(window.0 as isize);
        }
        HWND(lent.window.get() as *mut _)
    })
}

/// From here on a program that reads the clipboard gets the text.
pub fn offer_clipboard_text() {
    LENT.with(|lent| lent.offered.set(true));
}

/// Answers the programs waiting for the text, which are blocked until this runs; true once one
/// has it.
pub fn serve_clipboard_text() -> bool {
    let mut message = MSG::default();
    unsafe {
        while PeekMessageW(&mut message, None, 0, 0, PM_REMOVE).as_bool() {
            DispatchMessageW(&message);
        }
    }
    LENT.with(|lent| lent.read.get())
}

pub fn clipboard_is_free() -> bool {
    with_clipboard(None, || ()).is_ok()
}

pub fn register_format(name: &str) -> u32 {
    unsafe { RegisterClipboardFormatW(&HSTRING::from(name)) }
}

fn format_name(format: u32) -> String {
    let mut name = [0u16; 256];
    let length = unsafe { GetClipboardFormatNameW(format, &mut name) };
    String::from_utf16_lossy(&name[..length.max(0) as usize])
}

fn has(format: u32) -> bool {
    unsafe { IsClipboardFormatAvailable(format) }.is_ok()
}

fn read_format(format: u32, room: usize) -> Option<Vec<u8>> {
    let handle = unsafe { GetClipboardData(format) }.ok()?;
    if format == CF_ENHMETAFILE {
        let drawing = HENHMETAFILE(handle.0);
        let size = unsafe { GetEnhMetaFileBits(drawing, None) } as usize;
        if size == 0 || size > room {
            return None;
        }
        let mut data = vec![0u8; size];
        let copied = unsafe { GetEnhMetaFileBits(drawing, Some(&mut data)) } as usize;
        return (copied == size).then_some(data);
    }
    let memory = HGLOBAL(handle.0);
    let size = unsafe { GlobalSize(memory) };
    if size > room {
        return None;
    }
    if size == 0 {
        return Some(Vec::new());
    }
    let start = unsafe { GlobalLock(memory) };
    if start.is_null() {
        return None;
    }
    let data = unsafe { std::slice::from_raw_parts(start.cast::<u8>(), size) }.to_vec();
    let _ = unsafe { GlobalUnlock(memory) };
    Some(data)
}

fn write_format(format: u32, data: &[u8]) -> bool {
    if format == CF_ENHMETAFILE {
        let drawing = unsafe { SetEnhMetaFileBits(data) };
        return unsafe { SetClipboardData(format, HANDLE(drawing.0)) }.is_ok();
    }
    let Ok(memory) = (unsafe { GlobalAlloc(GMEM_MOVEABLE, data.len().max(1)) }) else {
        return false;
    };
    unsafe {
        let start = GlobalLock(memory);
        if !start.is_null() {
            std::ptr::copy_nonoverlapping(data.as_ptr(), start.cast::<u8>(), data.len());
            let _ = GlobalUnlock(memory);
            if SetClipboardData(format, HANDLE(memory.0)).is_ok() {
                return true;
            }
        }
        let _ = GlobalFree(memory);
    }
    false
}

fn replace_all(formats: &[ClipboardFormat]) -> bool {
    if unsafe { EmptyClipboard() }.is_err() {
        return false;
    }
    let mut complete = true;
    for entry in formats {
        complete &= write_format(entry.format, &entry.data);
    }
    complete
}

fn listed_formats() -> Vec<u32> {
    let mut listed = Vec::new();
    let mut format = unsafe { EnumClipboardFormats(0) };
    while format != 0 {
        listed.push(format);
        format = unsafe { EnumClipboardFormats(format) };
    }
    listed
}

fn save_formats() -> Option<Vec<ClipboardFormat>> {
    if unsafe { GetClipboardOwner() }.is_ok_and(|owner| unsafe { IsHungAppWindow(owner) }.as_bool())
    {
        return None;
    }
    let listed = listed_formats();
    let image = listed.contains(&CF_DIB) || listed.contains(&CF_DIBV5);
    let mut room = MAX_SAVED_BYTES;
    let mut saved = Vec::new();
    for &format in &listed {
        // Windows makes these again from the image or drawing that is saved.
        if image && matches!(format, CF_BITMAP | CF_PALETTE) {
            continue;
        }
        if format == CF_METAFILEPICT && listed.contains(&CF_ENHMETAFILE) {
            continue;
        }
        let registered = format >= FIRST_REGISTERED;
        if !registered
            && (format > CF_DIBV5 || matches!(format, CF_BITMAP | CF_PALETTE | CF_METAFILEPICT))
        {
            return None;
        }
        let name = if registered {
            format_name(format)
        } else {
            String::new()
        };
        // A pointer to the program that copied, meaningless once the clipboard changes hands.
        if name == "DataObject" {
            continue;
        }
        let Some(data) = read_format(format, room) else {
            // Copied files are listed by path; their contents only exist for virtual files.
            if name == "FileContents" && listed.contains(&CF_HDROP) {
                continue;
            }
            return None;
        };
        room -= data.len();
        saved.push(ClipboardFormat { format, data });
    }
    Some(saved)
}

/// Everything on the clipboard; `None` when some of it could not be put back later.
pub fn save_clipboard() -> Result<Option<SavedClipboard>, Busy> {
    let formats = with_clipboard(None, save_formats)?;
    Ok(formats.map(|formats| SavedClipboard {
        sequence: unsafe { GetClipboardSequenceNumber() },
        formats,
    }))
}

/// Puts `text` on the clipboard in place of `saved`; false when it changed since, untouched.
pub fn put_clipboard_text(text: &str, saved: &SavedClipboard) -> Result<bool, Busy> {
    with_clipboard(Some(lender()), || {
        if unsafe { GetClipboardSequenceNumber() } != saved.sequence {
            return false;
        }
        let lines = text.replace("\r\n", "\n").replace('\n', "\r\n");
        LENT.with(|lent| {
            *lent.content.borrow_mut() = lines
                .encode_utf16()
                .chain(std::iter::once(0))
                .flat_map(u16::to_le_bytes)
                .collect();
            lent.offered.set(false);
            lent.read.set(false);
        });
        let marks: Vec<ClipboardFormat> = std::iter::once(OURS)
            .chain(PRIVACY_MARKS)
            .map(|name| ClipboardFormat {
                format: register_format(name),
                data: vec![0; 4],
            })
            .collect();
        if replace_all(&marks) {
            // Without content Windows asks the lender for it; a null result is not a failure here.
            let _ = unsafe { SetClipboardData(CF_UNICODETEXT, HANDLE::default()) };
            if has(CF_UNICODETEXT) {
                return true;
            }
        }
        replace_all(&saved.formats);
        false
    })
}

/// Puts `saved` back unless someone copied something else meanwhile.
pub fn restore_clipboard(saved: &SavedClipboard) -> Result<bool, Busy> {
    with_clipboard(None, || {
        !has(register_format(OURS)) || replace_all(&saved.formats)
    })
}
