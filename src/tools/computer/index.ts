export { ComputerController, createComputerTool } from "./tool.js";
export { encodePngBgra, crc32 } from "./png.js";
export { parseKeyCombo, KEY_NAMES } from "./keys.js";
export type { KeyStroke, ParsedKeyCombo } from "./keys.js";
export {
  absoluteCoordinate,
  clampScrollNotches,
  COMPUTER_UNAVAILABLE_MESSAGE,
  createDefaultBackend,
  MAX_SCROLL_NOTCHES,
  mouseAbsolute,
  restoreForegroundWindow,
  UnavailableBackend,
  wheelData,
} from "./backend.js";
export type { ComputerBackend, MouseButton, ScreenCapture } from "./backend.js";
export { typeText } from "./type-text.js";
export { WindowsBackend } from "./win32.js";
