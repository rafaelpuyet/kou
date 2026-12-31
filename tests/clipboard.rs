//! Runs the real Windows clipboard calls in a window station of its own, never on the person's
//! clipboard. One test only: the station belongs to the whole process.
#![cfg(windows)]
use std::io::{BufRead, BufReader, Write};

use kou::tools::computer::clipboard::{
    ClipboardFormat, SavedClipboard, offer_clipboard_text, put_clipboard_text, register_format,
    restore_clipboard, save_clipboard, serve_clipboard_text,
};
use kou::tools::computer::lend_clipboard;
use windows::Win32::Foundation::{HANDLE, HWND};
use windows::Win32::System::DataExchange::{CloseClipboard, EmptyClipboard, OpenClipboard};
use windows::core::PCWSTR;

const TEXT: u32 = 13;

#[link(name = "user32")]
unsafe extern "system" {
    fn CreateWindowStationW(name: *const u16, flags: u32, access: u32, sa: *const u8) -> HANDLE;
    fn SetProcessWindowStation(station: HANDLE) -> i32;
    fn CreateDesktopW(
        name: PCWSTR,
        device: *const u16,
        mode: *const u8,
        flags: u32,
        access: u32,
        sa: *const u8,
    ) -> HANDLE;
    fn SetThreadDesktop(desktop: HANDLE) -> i32;
    fn GetProcessWindowStation() -> HANDLE;
    fn GetUserObjectInformationW(
        object: HANDLE,
        index: i32,
        info: *mut u16,
        size: u32,
        needed: *mut u32,
    ) -> i32;
}

fn isolate() -> HANDLE {
    unsafe {
        let null = std::ptr::null();
        let station = CreateWindowStationW(null, 0, 0x37f, null.cast());
        assert_ne!(SetProcessWindowStation(station), 0);
        let desktop = CreateDesktopW(
            windows::core::w!("test"),
            null,
            null.cast(),
            0,
            0x1ff,
            null.cast(),
        );
        assert_ne!(SetThreadDesktop(desktop), 0);
        let mut name = [0u16; 128];
        GetUserObjectInformationW(
            GetProcessWindowStation(),
            2,
            name.as_mut_ptr(),
            256,
            std::ptr::null_mut(),
        );
        let name = String::from_utf16_lossy(&name);
        assert!(!name.starts_with("WinSta0") && !name.starts_with('\0'));
        // The station can outlive a run, with whatever that run left in it.
        OpenClipboard(HWND::default()).unwrap();
        EmptyClipboard().unwrap();
        CloseClipboard().unwrap();
        desktop
    }
}

fn save() -> SavedClipboard {
    save_clipboard().unwrap().unwrap()
}

fn utf16(text: &str) -> Vec<u8> {
    text.encode_utf16().flat_map(u16::to_le_bytes).collect()
}

fn entry(format: u32, data: Vec<u8>) -> ClipboardFormat {
    ClipboardFormat { format, data }
}

fn text_of(formats: &[ClipboardFormat]) -> Option<Vec<u8>> {
    formats
        .iter()
        .find(|entry| entry.format == TEXT)
        .map(|entry| entry.data.clone())
}

fn copy(formats: Vec<ClipboardFormat>) {
    assert_eq!(put_clipboard_text("placeholder", &save()), Ok(true));
    let content = SavedClipboard {
        sequence: 0,
        formats,
    };
    assert_eq!(restore_clipboard(&content), Ok(true));
}

#[test]
fn lends_the_clipboard_and_gives_back_text_images_and_files_as_they_were() {
    let desktop = isolate();
    let mut image = vec![0u8; 56];
    image[0] = 40;
    image[4] = 2;
    image[8] = 2;
    image[12] = 1;
    image[14] = 32;
    let mut files = vec![0u8; 20];
    files[0] = 20;
    files[16] = 1;
    files.extend(utf16("C:\\a.txt\0\0"));
    let contents = [
        vec![],
        vec![
            entry(TEXT, utf16("antes\0")),
            entry(register_format("HTML Format"), b"<b>antes</b>\0".to_vec()),
        ],
        vec![entry(8, image)],
        vec![
            entry(15, files),
            entry(register_format("Preferred DropEffect"), vec![2, 0, 0, 0]),
        ],
    ];
    for formats in contents {
        copy(formats);
        let before = save();
        assert_eq!(put_clipboard_text("uno\ndos", &before), Ok(true));
        // A program that watches the clipboard reads it before the paste: it gets nothing, and it
        // is no receipt.
        assert!(save_clipboard().unwrap().is_none());
        assert!(!serve_clipboard_text());
        offer_clipboard_text();
        let lent = save().formats;
        assert!(serve_clipboard_text());
        assert_eq!(text_of(&lent), Some(utf16("uno\r\ndos\0")));
        let private = register_format("ExcludeClipboardContentFromMonitorProcessing");
        assert!(lent.iter().any(|entry| entry.format == private));
        assert_eq!(restore_clipboard(&before), Ok(true));
        assert_eq!(save().formats, before.formats);
    }

    let old = save();
    copy(vec![entry(TEXT, utf16("nuevo\0"))]);
    let newer = save();
    assert_eq!(put_clipboard_text("dictado", &old), Ok(false));
    assert_eq!(restore_clipboard(&old), Ok(true));
    assert_eq!(save().formats, newer.formats);

    let (input, mut requests) = std::io::pipe().unwrap();
    let (answers, output) = std::io::pipe().unwrap();
    let desktop = desktop.0 as usize;
    // The loan process would join the person's own station, so its body runs here instead.
    let loan = std::thread::spawn(move || {
        assert_ne!(unsafe { SetThreadDesktop(HANDLE(desktop as *mut _)) }, 0);
        lend_clipboard(BufReader::new(input), output)
    });
    let mut answers = BufReader::new(answers).lines().map(Result::unwrap);
    assert_eq!(answers.next().unwrap(), "true");
    writeln!(requests, r#"{{"text":"dictado"}}"#).unwrap();
    assert_eq!(answers.next().unwrap(), "true");
    writeln!(requests, r#"{{"readWithinMs":2000}}"#).unwrap();
    let mut read = None;
    while read.is_none() {
        read = save_clipboard().ok().flatten();
    }
    assert_eq!(text_of(&read.unwrap().formats), Some(utf16("dictado\0")));
    assert_eq!(answers.next().unwrap(), "true");
    drop(requests);
    assert_eq!(loan.join().unwrap(), 0);
    assert_eq!(save().formats, newer.formats);
}
