import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

export interface Win32Api {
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
  getAsyncKeyState: (vk: number) => number;
  getClassName: (handle: number, name: Buffer, max: number) => number;
  postMessage: (handle: number, message: number, wParam: number, lParam: number) => number;
  keybdEvent: (vk: number, scan: number, flags: number, extra: number) => void;
  switchToThisWindow: (handle: number, altTab: number) => void;
  getLastError: () => number;
  setLastError: (code: number) => void;
}

let cachedApi: Win32Api | null = null;
let initFailed = false;

export function loadWin32Api(): Win32Api | null {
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
      getAsyncKeyState: user32.func("int16 __stdcall GetAsyncKeyState(int vKey)"),
      getClassName: user32.func("int __stdcall GetClassNameW(uintptr_t hWnd, void *lpClassName, int nMaxCount)"),
      postMessage: user32.func("int __stdcall PostMessageW(uintptr_t hWnd, uint32 msg, uintptr_t wParam, intptr_t lParam)"),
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
