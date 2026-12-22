import { createRequire } from "node:module";
import type { ComputerBackend, MouseButton, ScreenCapture } from "./backend.js";
import { mouseAbsolute } from "./backend.js";

const require = createRequire(import.meta.url);

const INPUT_MOUSE = 0;
const INPUT_KEYBOARD = 1;
const MOUSEEVENTF_MOVE = 0x0001;
const MOUSEEVENTF_ABSOLUTE = 0x8000;
const MOUSEEVENTF_LEFTDOWN = 0x0002;
const MOUSEEVENTF_LEFTUP = 0x0004;
const MOUSEEVENTF_RIGHTDOWN = 0x0008;
const MOUSEEVENTF_RIGHTUP = 0x0010;
const MOUSEEVENTF_MIDDLEDOWN = 0x0020;
const MOUSEEVENTF_MIDDLEUP = 0x0040;
const MOUSEEVENTF_WHEEL = 0x0800;
const MOUSEEVENTF_HWHEEL = 0x1000;
const KEYEVENTF_KEYUP = 0x0002;
const KEYEVENTF_UNICODE = 0x0004;
const KEYEVENTF_EXTENDEDKEY = 0x0001;
const SRCCOPY = 0x00cc0020;
const SM_CXSCREEN = 0;
const SM_CYSCREEN = 1;
const WHEEL_DELTA = 120;
const SW_RESTORE = 9;
const VK_MENU = 0x12;

interface Win32Api {
  koffi: typeof import("koffi");
  inputType: import("koffi").TypeObject;
  sendInput: (count: number, inputs: Buffer, size: number) => number;
  getSystemMetrics: (index: number) => number;
  getCursorPos: (point: Buffer) => number;
  getDC: (window: unknown) => unknown;
  releaseDC: (window: unknown, dc: unknown) => number;
  createCompatibleDC: (dc: unknown) => unknown;
  createCompatibleBitmap: (dc: unknown, width: number, height: number) => unknown;
  selectObject: (dc: unknown, object: unknown) => unknown;
  bitBlt: (
    dc: unknown,
    x: number,
    y: number,
    width: number,
    height: number,
    source: unknown,
    sourceX: number,
    sourceY: number,
    rop: number,
  ) => number;
  getDIBits: (
    dc: unknown,
    bitmap: unknown,
    start: number,
    lines: number,
    bits: Buffer,
    info: Buffer,
    usage: number,
  ) => number;
  deleteObject: (object: unknown) => number;
  deleteDC: (dc: unknown) => number;
  getForegroundWindow: () => number;
  setForegroundWindow: (handle: number) => number;
  showWindow: (handle: number, command: number) => number;
  isWindow: (handle: number) => number;
  isIconic: (handle: number) => number;
  bringWindowToTop: (handle: number) => number;
  attachThreadInput: (attach: number, attachTo: number, flag: number) => number;
  getWindowThreadProcessId: (handle: number, processId: Buffer) => number;
  getCurrentThreadId: () => number;
  keybdEvent: (vk: number, scan: number, flags: number, extra: number) => void;
  switchToThisWindow: (handle: number, altTab: number) => void;
  getLastError: () => number;
  setLastError: (code: number) => void;
}

let cachedApi: Win32Api | null = null;
let initFailed = false;

function loadWin32Api(): Win32Api | null {
  if (cachedApi !== null) return cachedApi;
  if (initFailed) return null;
  try {
    const koffi = require("koffi") as typeof import("koffi");
    const user32 = koffi.load("user32.dll");
    const gdi32 = koffi.load("gdi32.dll");
    const kernel32 = koffi.load("kernel32.dll");
    const mouseInput = koffi.struct("KOU_MOUSEINPUT", {
      dx: "int32",
      dy: "int32",
      mouseData: "uint32",
      dwFlags: "uint32",
      time: "uint32",
      dwExtraInfo: "uintptr_t",
    });
    const keybdInput = koffi.struct("KOU_KEYBDINPUT", {
      wVk: "uint16",
      wScan: "uint16",
      dwFlags: "uint32",
      time: "uint32",
      dwExtraInfo: "uintptr_t",
    });
    const inputUnion = koffi.union("KOU_INPUT_UNION", {
      mi: mouseInput,
      ki: keybdInput,
    });
    const inputType = koffi.struct("KOU_INPUT", {
      type: "uint32",
      u: inputUnion,
    });
    const api: Win32Api = {
      koffi,
      inputType,
      sendInput: user32.func("uint32 __stdcall SendInput(uint32 cInputs, void *pInputs, int cbSize)"),
      getSystemMetrics: user32.func("int __stdcall GetSystemMetrics(int nIndex)"),
      getCursorPos: user32.func("int __stdcall GetCursorPos(void *lpPoint)"),
      getDC: user32.func("void * __stdcall GetDC(void *hWnd)"),
      releaseDC: user32.func("int __stdcall ReleaseDC(void *hWnd, void *hdc)"),
      createCompatibleDC: gdi32.func("void * __stdcall CreateCompatibleDC(void *hdc)"),
      createCompatibleBitmap: gdi32.func(
        "void * __stdcall CreateCompatibleBitmap(void *hdc, int cx, int cy)",
      ),
      selectObject: gdi32.func("void * __stdcall SelectObject(void *hdc, void *obj)"),
      bitBlt: gdi32.func(
        "int __stdcall BitBlt(void *hdc, int x, int y, int cx, int cy, void *hdcSrc, int x1, int y1, uint32 rop)",
      ),
      getDIBits: gdi32.func(
        "int __stdcall GetDIBits(void *hdc, void *hbm, uint32 start, uint32 lines, void *bits, void *bmi, uint32 usage)",
      ),
      deleteObject: gdi32.func("int __stdcall DeleteObject(void *obj)"),
      deleteDC: gdi32.func("int __stdcall DeleteDC(void *hdc)"),
      getForegroundWindow: user32.func("uintptr_t __stdcall GetForegroundWindow()"),
      setForegroundWindow: user32.func("int __stdcall SetForegroundWindow(uintptr_t hWnd)"),
      showWindow: user32.func("int __stdcall ShowWindow(uintptr_t hWnd, int nCmdShow)"),
      isWindow: user32.func("int __stdcall IsWindow(uintptr_t hWnd)"),
      isIconic: user32.func("int __stdcall IsIconic(uintptr_t hWnd)"),
      bringWindowToTop: user32.func("int __stdcall BringWindowToTop(uintptr_t hWnd)"),
      attachThreadInput: user32.func(
        "int __stdcall AttachThreadInput(uint32 idAttach, uint32 idAttachTo, int fAttach)",
      ),
      getWindowThreadProcessId: user32.func(
        "uint32 __stdcall GetWindowThreadProcessId(uintptr_t hWnd, void *lpdwProcessId)",
      ),
      getCurrentThreadId: kernel32.func("uint32 __stdcall GetCurrentThreadId()"),
      keybdEvent: user32.func(
        "void __stdcall keybd_event(uint8 bVk, uint8 bScan, uint32 dwFlags, uintptr_t dwExtraInfo)",
      ),
      switchToThisWindow: user32.func(
        "void __stdcall SwitchToThisWindow(uintptr_t hWnd, int fAltTab)",
      ),
      getLastError: kernel32.func("uint32 __stdcall GetLastError()"),
      setLastError: kernel32.func("void __stdcall SetLastError(uint32 dwErrCode)"),
    };
    setDpiAwareness(user32);
    cachedApi = api;
    return api;
  } catch {
    initFailed = true;
    return null;
  }
}

function setDpiAwareness(user32: import("koffi").LibraryHandle): void {
  try {
    const setContext = user32.func("int __stdcall SetProcessDpiAwarenessContext(intptr_t value)");
    if (setContext(-4) !== 0) return;
  } catch {
    // Older Windows builds lack the per-monitor v2 entry point; fall back below.
  }
  try {
    const setAware = user32.func("int __stdcall SetProcessDPIAware()");
    setAware();
  } catch {
    // DPI awareness is best effort; the process may already have it set.
  }
}

const BUTTON_FLAGS: Record<MouseButton, { down: number; up: number }> = {
  left: { down: MOUSEEVENTF_LEFTDOWN, up: MOUSEEVENTF_LEFTUP },
  right: { down: MOUSEEVENTF_RIGHTDOWN, up: MOUSEEVENTF_RIGHTUP },
  middle: { down: MOUSEEVENTF_MIDDLEDOWN, up: MOUSEEVENTF_MIDDLEUP },
};

export class WindowsBackend implements ComputerBackend {
  readonly platform: NodeJS.Platform = "win32";

  private api(): Win32Api {
    const api = loadWin32Api();
    if (api === null) {
      throw new Error("computer use requires a local Windows desktop session; the Windows API is unavailable");
    }
    return api;
  }

  available(): boolean {
    try {
      const api = this.api();
      const dc = api.getDC(null);
      if (!dc) return false;
      api.releaseDC(null, dc);
      return api.getSystemMetrics(SM_CXSCREEN) > 0 && api.getSystemMetrics(SM_CYSCREEN) > 0;
    } catch {
      return false;
    }
  }

  screenSize(): { width: number; height: number } {
    const api = this.api();
    return {
      width: api.getSystemMetrics(SM_CXSCREEN),
      height: api.getSystemMetrics(SM_CYSCREEN),
    };
  }

  cursorPosition(): { x: number; y: number } {
    const api = this.api();
    const point = Buffer.alloc(8);
    if (api.getCursorPos(point) === 0) throw new Error("computer: could not read the cursor position");
    return { x: point.readInt32LE(0), y: point.readInt32LE(4) };
  }

  private sendMouse(dx: number, dy: number, mouseData: number, flags: number): void {
    const api = this.api();
    const input = Buffer.alloc(api.koffi.sizeof(api.inputType));
    api.koffi.encode(input, 0, api.inputType, {
      type: INPUT_MOUSE,
      u: {
        mi: {
          dx,
          dy,
          mouseData: mouseData >>> 0,
          dwFlags: flags,
          time: 0,
          dwExtraInfo: 0,
        },
      },
    });
    if (api.sendInput(1, input, input.length) !== 1) {
      throw new Error("computer: SendInput failed for mouse input");
    }
  }

  private sendKey(vk: number, scan: number, flags: number): void {
    const api = this.api();
    const input = Buffer.alloc(api.koffi.sizeof(api.inputType));
    api.koffi.encode(input, 0, api.inputType, {
      type: INPUT_KEYBOARD,
      u: {
        ki: { wVk: vk, wScan: scan, dwFlags: flags, time: 0, dwExtraInfo: 0 },
      },
    });
    if (api.sendInput(1, input, input.length) !== 1) {
      throw new Error("computer: SendInput failed for keyboard input");
    }
  }

  moveTo(x: number, y: number): void {
    const { width, height } = this.screenSize();
    const { dx, dy } = mouseAbsolute(x, y, width, height);
    this.sendMouse(dx, dy, 0, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE);
  }

  button(button: MouseButton, down: boolean): void {
    const flags = BUTTON_FLAGS[button];
    this.sendMouse(0, 0, 0, down ? flags.down : flags.up);
  }

  wheel(deltaX: number, deltaY: number): void {
    const horizontal = Math.trunc(deltaX);
    const vertical = Math.trunc(deltaY);
    for (let i = 0; i < Math.abs(vertical); i += 1) {
      this.sendMouse(0, 0, vertical > 0 ? WHEEL_DELTA : -WHEEL_DELTA, MOUSEEVENTF_WHEEL);
    }
    for (let i = 0; i < Math.abs(horizontal); i += 1) {
      this.sendMouse(0, 0, horizontal > 0 ? WHEEL_DELTA : -WHEEL_DELTA, MOUSEEVENTF_HWHEEL);
    }
  }

  key(vk: number, down: boolean, extended: boolean): void {
    let flags = down ? 0 : KEYEVENTF_KEYUP;
    if (extended) flags |= KEYEVENTF_EXTENDEDKEY;
    this.sendKey(vk, 0, flags);
  }

  unicode(codeUnit: number, down: boolean): void {
    this.sendKey(0, codeUnit & 0xffff, KEYEVENTF_UNICODE | (down ? 0 : KEYEVENTF_KEYUP));
  }

  text(text: string): void {
    const api = this.api();
    const normalized = text.replace(/\r\n/g, "\n");
    const size = api.koffi.sizeof(api.inputType);
    const units: number[] = [];
    for (let i = 0; i < normalized.length; i += 1) {
      const code = normalized.charCodeAt(i);
      units.push(code === 0x0a ? 0x0d : code);
    }
    // Windows SendInput takes up to 4096 inputs per call; two per code unit.
    for (let offset = 0; offset < units.length; offset += 2048) {
      const slice = units.slice(offset, offset + 2048);
      const buffer = Buffer.alloc(size * slice.length * 2);
      let index = 0;
      for (const unit of slice) {
        for (const flags of [KEYEVENTF_UNICODE, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP]) {
          api.koffi.encode(buffer, index * size, api.inputType, {
            type: INPUT_KEYBOARD,
            u: { ki: { wVk: 0, wScan: unit & 0xffff, dwFlags: flags, time: 0, dwExtraInfo: 0 } },
          });
          index += 1;
        }
      }
      // SendInput's third argument is sizeof(INPUT), not the total buffer length; anything else
      // fails with ERROR_INVALID_PARAMETER before a single event is inserted.
      api.setLastError(0);
      const sent = api.sendInput(index, buffer, size);
      if (sent !== index) {
        const code = api.getLastError();
        // Windows does not report an error code when UIPI blocks input, so a clean last-error
        // value points at an elevated target instead of an API failure.
        const reason =
          code !== 0
            ? `Windows error ${code}`
            : "the target window may be running as administrator";
        const progress = sent > 0 ? `; ${sent}/${index} events sent` : "";
        throw new Error(
          `computer: SendInput failed for keyboard input (${reason}${progress})`,
        );
      }
    }
  }

  foregroundWindow(): number | null {
    const api = this.api();
    const handle = api.getForegroundWindow();
    return handle > 0 ? handle : null;
  }

  focusWindow(handle: number): boolean {
    if (!Number.isInteger(handle) || handle <= 0) return false;
    const api = this.api();
    if (api.isWindow(handle) === 0) return false;
    if (api.getForegroundWindow() === handle) return true;
    if (api.isIconic(handle) !== 0) api.showWindow(handle, SW_RESTORE);
    // A background process cannot take the foreground on its own; a harmless Alt tap lifts
    // the lock so SetForegroundWindow accepts the target.
    api.keybdEvent(VK_MENU, 0, 0, 0);
    api.keybdEvent(VK_MENU, 0, KEYEVENTF_KEYUP, 0);
    api.setForegroundWindow(handle);
    if (api.getForegroundWindow() === handle) return true;
    const current = api.getCurrentThreadId();
    const foreground = api.getForegroundWindow();
    const processId = Buffer.alloc(4);
    const foregroundThread =
      foreground > 0 ? api.getWindowThreadProcessId(foreground, processId) : 0;
    if (foregroundThread !== 0 && foregroundThread !== current) {
      api.attachThreadInput(current, foregroundThread, 1);
      api.bringWindowToTop(handle);
      api.setForegroundWindow(handle);
      api.attachThreadInput(current, foregroundThread, 0);
    }
    if (api.getForegroundWindow() === handle) return true;
    api.switchToThisWindow(handle, 1);
    return api.getForegroundWindow() === handle;
  }

  captureScreen(): ScreenCapture {
    const api = this.api();
    const width = api.getSystemMetrics(SM_CXSCREEN);
    const height = api.getSystemMetrics(SM_CYSCREEN);
    if (width <= 0 || height <= 0) throw new Error("computer: no primary screen is available");
    const screenDc = api.getDC(null);
    if (!screenDc) throw new Error("computer: could not access the desktop display");
    const memoryDc = api.createCompatibleDC(screenDc);
    const bitmap = api.createCompatibleBitmap(screenDc, width, height);
    if (!memoryDc || !bitmap) {
      if (bitmap) api.deleteObject(bitmap);
      if (memoryDc) api.deleteDC(memoryDc);
      api.releaseDC(null, screenDc);
      throw new Error("computer: could not allocate a screen capture surface");
    }
    const previous = api.selectObject(memoryDc, bitmap);
    let selected = true;
    try {
      if (api.bitBlt(memoryDc, 0, 0, width, height, screenDc, 0, 0, SRCCOPY) === 0) {
        throw new Error("computer: screen capture failed (BitBlt)");
      }
      api.selectObject(memoryDc, previous);
      selected = false;
      const header = Buffer.alloc(40);
      header.writeUInt32LE(40, 0);
      header.writeInt32LE(width, 4);
      header.writeInt32LE(-height, 8);
      header.writeUInt16LE(1, 12);
      header.writeUInt16LE(32, 14);
      header.writeUInt32LE(0, 16);
      const bits = Buffer.alloc(width * height * 4);
      const lines = api.getDIBits(screenDc, bitmap, 0, height, bits, header, 0);
      if (lines !== height) throw new Error("computer: screen capture failed (GetDIBits)");
      return { width, height, bgra: bits };
    } finally {
      if (selected) api.selectObject(memoryDc, previous);
      api.deleteObject(bitmap);
      api.deleteDC(memoryDc);
      api.releaseDC(null, screenDc);
    }
  }
}
