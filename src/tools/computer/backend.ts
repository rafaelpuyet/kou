import { WindowsBackend } from "./win32.js";

export type MouseButton = "left" | "right" | "middle";

export interface ScreenCapture {
  width: number;
  height: number;
  bgra: Buffer;
}

/** Win32 input and capture behind an interface so tests never touch the real desktop. */
export interface ComputerBackend {
  readonly platform: NodeJS.Platform;
  available(): boolean;
  screenSize(): { width: number; height: number };
  cursorPosition(): { x: number; y: number };
  moveTo(x: number, y: number): void;
  button(button: MouseButton, down: boolean): void;
  wheel(deltaX: number, deltaY: number): void;
  key(vk: number, down: boolean, extended: boolean): void;
  unicode(codeUnit: number, down: boolean): void;
  /** Sends down/up events for every code unit in one SendInput call; `typeText` paces long text. */
  text(text: string): void;
  captureScreen(): ScreenCapture;
  foregroundWindow(): number | null;
  focusWindow(handle: number): boolean;
  /** True while Shift, Ctrl, Alt or the Windows key is down. */
  modifiersHeld?(): boolean;
  /** False for windows, such as some terminals, where Ctrl+V does something else. */
  pastesWithCtrlV?(window: number): boolean;
}

/** Gives the foreground back to a captured window, retrying until Windows settles it. */
export async function restoreForegroundWindow(
  backend: ComputerBackend,
  handle: number,
): Promise<boolean> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (backend.focusWindow(handle)) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      if (backend.foregroundWindow() === handle) return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return backend.foregroundWindow() === handle;
}

export const MAX_SCROLL_NOTCHES = 20;
export const WHEEL_DELTA = 120;

/** Clamps wheel notches to one call's limit; keeps the sign and whole notches. */
export function clampScrollNotches(notches: number): number {
  if (!Number.isFinite(notches)) return 0;
  const whole = Math.trunc(notches);
  return Math.max(-MAX_SCROLL_NOTCHES, Math.min(MAX_SCROLL_NOTCHES, whole));
}

export function wheelData(notches: number): number {
  return clampScrollNotches(notches) * WHEEL_DELTA;
}

/** Normalized absolute mouse coordinate (0..65535) over the primary screen. */
export function absoluteCoordinate(value: number, dimension: number): number {
  if (dimension <= 1) return 0;
  const clamped = Math.min(Math.max(value, 0), dimension - 1);
  return Math.round((clamped * 65535) / (dimension - 1));
}

export function mouseAbsolute(
  x: number,
  y: number,
  width: number,
  height: number,
): { dx: number; dy: number } {
  return { dx: absoluteCoordinate(x, width), dy: absoluteCoordinate(y, height) };
}

export const COMPUTER_UNAVAILABLE_MESSAGE =
  "computer use requires a local Windows desktop session; it is not available in Docker, remote or headless environments";

export class UnavailableBackend implements ComputerBackend {
  constructor(readonly platform: NodeJS.Platform) {}

  available(): boolean {
    return false;
  }

  private fail(): never {
    throw new Error(COMPUTER_UNAVAILABLE_MESSAGE);
  }

  screenSize(): { width: number; height: number } {
    return this.fail();
  }

  cursorPosition(): { x: number; y: number } {
    return this.fail();
  }

  moveTo(): void {
    this.fail();
  }

  button(): void {
    this.fail();
  }

  wheel(): void {
    this.fail();
  }

  key(): void {
    this.fail();
  }

  unicode(): void {
    this.fail();
  }

  text(): void {
    this.fail();
  }

  captureScreen(): ScreenCapture {
    return this.fail();
  }

  foregroundWindow(): number | null {
    return null;
  }

  focusWindow(): boolean {
    return false;
  }
}

export function createDefaultBackend(): ComputerBackend {
  if (process.platform === "win32") {
    return new WindowsBackend();
  }
  return new UnavailableBackend(process.platform);
}
