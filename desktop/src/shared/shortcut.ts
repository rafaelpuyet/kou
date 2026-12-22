export const DEFAULT_CAPTURE_SHORTCUT = "CommandOrControl+Alt+S";
export const DEFAULT_DICTATION_SHORTCUT = "CommandOrControl+Space";

export interface ShortcutKeyEvent {
  key: string;
  code?: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
}

const MODIFIER_KEYS = new Set(["Control", "Alt", "Shift", "Meta", "AltGraph", "OS", "Super"]);

const KEY_NAMES: Record<string, string> = {
  " ": "Space",
  Spacebar: "Space",
  Escape: "Esc",
  Esc: "Esc",
  Enter: "Enter",
  Tab: "Tab",
  Backspace: "Backspace",
  Delete: "Delete",
  Insert: "Insert",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  PrintScreen: "PrintScreen",
  ContextMenu: "ContextMenu",
  "+": "Plus",
};

const MODIFIER_TOKENS =
  /^(?:CommandOrControl|CmdOrCtrl|Command|Cmd|Control|Ctrl|Alt|AltGr|Shift|Super|Meta)$/;

/** Converts a renderer keyboard event into an Electron accelerator string. */
export function acceleratorFromKeyboardEvent(input: ShortcutKeyEvent): string | null {
  if (MODIFIER_KEYS.has(input.key)) return null;
  const rawKey = input.key;
  const isFunctionKey = /^F(?:[1-9]|1[0-9]|2[0-4])$/.test(rawKey);
  const hasPrimary = input.ctrlKey || input.altKey || input.metaKey;
  const hasShiftPrint = input.shiftKey && rawKey === "PrintScreen";
  if (!hasPrimary && !isFunctionKey && !hasShiftPrint) return null;
  let key = KEY_NAMES[rawKey];
  if (!key) {
    if (isFunctionKey) key = rawKey;
    else if (rawKey.length === 1) key = rawKey.toUpperCase();
    else return null;
  }
  const parts: string[] = [];
  if (input.ctrlKey) parts.push("CommandOrControl");
  if (input.altKey) parts.push("Alt");
  if (input.shiftKey) parts.push("Shift");
  if (input.metaKey) parts.push("Super");
  parts.push(key);
  return parts.join("+");
}

export function isValidAccelerator(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed === "") return false;
  const parts = trimmed.split("+");
  if (parts.length < 2) return false;
  const key = parts[parts.length - 1] ?? "";
  if (key.trim() === "" || MODIFIER_TOKENS.test(key.trim())) return false;
  const modifiers = parts.slice(0, -1);
  if (modifiers.some((part) => !MODIFIER_TOKENS.test(part.trim()))) return false;
  return modifiers.some((part) => part.trim() !== "");
}

/** Human readable form for settings: Ctrl + Alt + S. */
export function formatAccelerator(accelerator: string): string {
  return accelerator
    .split("+")
    .map((part) => {
      const token = part.trim();
      if (token === "CommandOrControl" || token === "CmdOrCtrl") return "Ctrl";
      if (token === "Super" || token === "Meta") return "Win";
      return token;
    })
    .filter((part) => part !== "")
    .join(" + ");
}
