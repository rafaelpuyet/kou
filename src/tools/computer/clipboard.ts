import { createRequire } from "node:module";

const CF_METAFILEPICT = 3;
const CF_DIB = 8;
const CF_PALETTE = 9;
const CF_UNICODETEXT = 13;
const CF_ENHMETAFILE = 14;
const CF_HDROP = 15;
const CF_DIBV5 = 17;
const CF_BITMAP = 2;
const GMEM_MOVEABLE = 2;
const HWND_MESSAGE = -3;
const GWLP_WNDPROC = -4;
const PM_REMOVE = 1;
const WM_RENDERFORMAT = 0x305;
const MAX_SAVED_BYTES = 256 * 1024 * 1024;
const OURS = "KouDictationText";
/** Windows and clipboard managers skip content that carries these. */
const PRIVACY_MARKS = [
  "ExcludeClipboardContentFromMonitorProcessing",
  "CanIncludeInClipboardHistory",
  "CanUploadToCloudClipboard",
];

type Api = ReturnType<typeof loadApi>;
let cached: Api | undefined;

function loadApi() {
  const koffi = createRequire(import.meta.url)("koffi") as typeof import("koffi");
  const user32 = koffi.load("user32.dll");
  const kernel32 = koffi.load("kernel32.dll");
  const gdi32 = koffi.load("gdi32.dll");
  const windowProc = koffi.proto("intptr_t __stdcall KouClipboardProc(uintptr_t hwnd, uint32 msg, uintptr_t wparam, intptr_t lparam)");
  const user = (signature: string) => user32.func(signature);
  const kernel = (signature: string) => kernel32.func(signature);
  return {
    createWindow: user("uintptr_t __stdcall CreateWindowExW(uint32 ex, str16 cls, str16 name, uint32 style, int x, int y, int w, int h, intptr_t parent, uintptr_t menu, uintptr_t inst, void *param)"),
    destroyWindow: user("int __stdcall DestroyWindow(uintptr_t hwnd)"),
    open: user("int __stdcall OpenClipboard(uintptr_t hwnd)"),
    close: user("int __stdcall CloseClipboard()"),
    empty: user("int __stdcall EmptyClipboard()"),
    next: user("uint32 __stdcall EnumClipboardFormats(uint32 format)"),
    get: user("uintptr_t __stdcall GetClipboardData(uint32 format)"),
    set: user("uintptr_t __stdcall SetClipboardData(uint32 format, uintptr_t mem)"),
    has: user("int __stdcall IsClipboardFormatAvailable(uint32 format)"),
    register: user("uint32 __stdcall RegisterClipboardFormatW(str16 name)"),
    formatName: user("int __stdcall GetClipboardFormatNameW(uint32 format, void *name, int max)"),
    sequence: user("uint32 __stdcall GetClipboardSequenceNumber()"),
    owner: user("uintptr_t __stdcall GetClipboardOwner()"),
    peek: user("int __stdcall PeekMessageW(void *msg, uintptr_t hwnd, uint32 min, uint32 max, uint32 remove)"),
    dispatch: user("intptr_t __stdcall DispatchMessageW(void *msg)"),
    defaultProc: user("intptr_t __stdcall DefWindowProcW(uintptr_t hwnd, uint32 msg, uintptr_t wparam, intptr_t lparam)"),
    setProc: user("intptr_t __stdcall SetWindowLongPtrW(uintptr_t hwnd, int index, KouClipboardProc *proc)"),
    callback: (run: (hwnd: number, msg: number, wparam: number, lparam: number) => number) => koffi.register(run, koffi.pointer(windowProc)),
    isHung: user("int __stdcall IsHungAppWindow(uintptr_t hwnd)"),
    alloc: kernel("uintptr_t __stdcall GlobalAlloc(uint32 flags, size_t bytes)"),
    free: kernel("uintptr_t __stdcall GlobalFree(uintptr_t mem)"),
    lock: kernel("uintptr_t __stdcall GlobalLock(uintptr_t mem)"),
    unlock: kernel("int __stdcall GlobalUnlock(uintptr_t mem)"),
    size: kernel("size_t __stdcall GlobalSize(uintptr_t mem)"),
    read: kernel32.func("RtlMoveMemory", "void", ["void *", "uintptr_t", "size_t"]),
    write: kernel32.func("RtlMoveMemory", "void", ["uintptr_t", "void *", "size_t"]),
    metafileBits: gdi32.func("uint32 __stdcall GetEnhMetaFileBits(uintptr_t emf, uint32 size, void *data)"),
    metafileFrom: gdi32.func("uintptr_t __stdcall SetEnhMetaFileBits(uint32 size, void *data)"),
  };
}

function win32(): Api {
  return (cached ??= loadApi());
}

export interface SavedClipboard {
  sequence: number;
  formats: Array<{ format: number; data: Buffer }>;
}

const messageWindow = (api: Api): number => Number(api.createWindow(0, "STATIC", "", 0, 0, 0, 0, 0, HWND_MESSAGE, 0, 0, null));

/** Runs `use` with the clipboard open, or returns undefined while another program has it. */
function withClipboard<T>(use: (api: Api) => T, owner?: number): T | undefined {
  const api = win32();
  // Without an owner window SetClipboardData may fail.
  const window = owner ?? messageWindow(api);
  try {
    if (api.open(window) === 0) return undefined;
    try {
      return use(api);
    } finally {
      api.close();
    }
  } finally {
    if (owner === undefined) api.destroyWindow(window);
  }
}

/** The text on loan. Windows asks for it when a program reads it, and that is the receipt.
 *  Programs that watch the clipboard read every change at once, so before the paste nobody gets it. */
const lent = { window: 0, content: Buffer.alloc(0), offered: false, read: false };

function lender(api: Api): number {
  if (lent.window !== 0) return lent.window;
  lent.window = messageWindow(api);
  api.setProc(lent.window, GWLP_WNDPROC, api.callback((hwnd, msg, wparam, lparam) => {
    if (msg !== WM_RENDERFORMAT) return Number(api.defaultProc(hwnd, msg, wparam, lparam));
    if (lent.offered) lent.read = writeFormat(api, Number(wparam), lent.content);
    return 0;
  }));
  return lent.window;
}

/** From here on a program that reads the clipboard gets the text. */
export function offerClipboardText(): void {
  lent.offered = true;
}

/** Answers the programs waiting for the text, which are blocked until this runs; true once one has it. */
export function serveClipboardText(): boolean {
  const api = win32();
  const message = Buffer.alloc(48);
  while (api.peek(message, 0, 0, 0, PM_REMOVE) !== 0) api.dispatch(message);
  return lent.read;
}

/** False while another program has the clipboard open. */
export function clipboardIsFree(): boolean {
  return withClipboard(() => true) === true;
}

function formatName(api: Api, format: number): string {
  const name = Buffer.alloc(512);
  return name.toString("utf16le", 0, Number(api.formatName(format, name, 256)) * 2);
}

function readFormat(api: Api, format: number, room: number): Buffer | null {
  const handle = Number(api.get(format));
  if (handle === 0) return null;
  if (format === CF_ENHMETAFILE) {
    const size = Number(api.metafileBits(handle, 0, null));
    if (size === 0 || size > room) return null;
    const data = Buffer.alloc(size);
    return Number(api.metafileBits(handle, size, data)) === size ? data : null;
  }
  const size = Number(api.size(handle));
  if (size > room) return null;
  const data = Buffer.alloc(size);
  if (size === 0) return data;
  const memory = Number(api.lock(handle));
  if (memory === 0) return null;
  api.read(data, memory, size);
  api.unlock(handle);
  return data;
}

/** Everything on the clipboard; null when some of it could not be put back later,
 *  undefined while another program has it open. */
export function saveClipboard(): SavedClipboard | null | undefined {
  const formats = withClipboard((api): SavedClipboard["formats"] | null => {
    if (Number(api.isHung(api.owner())) !== 0) return null;
    const listed: number[] = [];
    for (let format = Number(api.next(0)); format !== 0; format = Number(api.next(format))) listed.push(format);
    const image = listed.includes(CF_DIB) || listed.includes(CF_DIBV5);
    const saved: SavedClipboard["formats"] = [];
    let room = MAX_SAVED_BYTES;
    for (const format of listed) {
      // Windows makes these again from the image or drawing that is saved.
      if (image && (format === CF_BITMAP || format === CF_PALETTE)) continue;
      if (format === CF_METAFILEPICT && listed.includes(CF_ENHMETAFILE)) continue;
      const registered = format >= 0xc000;
      if (!registered && (format > CF_DIBV5 || format === CF_BITMAP || format === CF_PALETTE || format === CF_METAFILEPICT)) return null;
      const name = registered ? formatName(api, format) : "";
      // A pointer to the program that copied, meaningless once the clipboard changes hands.
      if (name === "DataObject") continue;
      const data = readFormat(api, format, room);
      if (data === null) {
        // Copied files are listed by path; their contents only exist for virtual files.
        if (name === "FileContents" && listed.includes(CF_HDROP)) continue;
        return null;
      }
      room -= data.length;
      saved.push({ format, data });
    }
    return saved;
  });
  return formats ? { sequence: Number(win32().sequence()), formats } : formats;
}

function writeFormat(api: Api, format: number, data: Buffer): boolean {
  if (format === CF_ENHMETAFILE) return Number(api.set(format, api.metafileFrom(data.length, data))) !== 0;
  const handle = Number(api.alloc(GMEM_MOVEABLE, Math.max(1, data.length)));
  if (handle === 0) return false;
  if (data.length > 0) {
    api.write(api.lock(handle), data, data.length);
    api.unlock(handle);
  }
  if (Number(api.set(format, handle)) !== 0) return true;
  api.free(handle);
  return false;
}

function replaceAll(api: Api, formats: SavedClipboard["formats"]): boolean {
  if (api.empty() === 0) return false;
  return formats.map(({ format, data }) => writeFormat(api, format, data)).every(Boolean);
}

/** Puts `text` on the clipboard in place of `saved`; false when it changed since, untouched. */
export function putClipboardText(text: string, saved: SavedClipboard): boolean | undefined {
  return withClipboard((api) => {
    if (Number(api.sequence()) !== saved.sequence) return false;
    lent.content = Buffer.from(`${text.replace(/\r?\n/g, "\r\n")}\0`, "utf16le");
    lent.offered = false;
    lent.read = false;
    const marks = [OURS, ...PRIVACY_MARKS].map((name) => ({ format: Number(api.register(name)), data: Buffer.alloc(4) }));
    if (replaceAll(api, marks)) {
      api.set(CF_UNICODETEXT, 0);
      if (api.has(CF_UNICODETEXT) !== 0) return true;
    }
    replaceAll(api, saved.formats);
    return false;
  }, lender(win32()));
}

/** Puts `saved` back unless someone copied something else meanwhile. */
export function restoreClipboard(saved: SavedClipboard): boolean | undefined {
  return withClipboard((api) => api.has(api.register(OURS)) === 0 || replaceAll(api, saved.formats));
}
