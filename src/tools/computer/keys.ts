export interface KeyStroke {
  vk: number;
  extended: boolean;
}

export interface ParsedKeyCombo {
  modifiers: KeyStroke[];
  key: KeyStroke | null;
}

const MODIFIER_KEYS: Record<string, KeyStroke> = {
  ctrl: { vk: 0x11, extended: false },
  control: { vk: 0x11, extended: false },
  shift: { vk: 0x10, extended: false },
  alt: { vk: 0x12, extended: false },
  win: { vk: 0x5b, extended: true },
  meta: { vk: 0x5b, extended: true },
};

const NAMED_KEYS: Record<string, KeyStroke> = {
  enter: { vk: 0x0d, extended: false },
  return: { vk: 0x0d, extended: false },
  tab: { vk: 0x09, extended: false },
  esc: { vk: 0x1b, extended: false },
  escape: { vk: 0x1b, extended: false },
  space: { vk: 0x20, extended: false },
  backspace: { vk: 0x08, extended: false },
  delete: { vk: 0x2e, extended: true },
  del: { vk: 0x2e, extended: true },
  insert: { vk: 0x2d, extended: true },
  ins: { vk: 0x2d, extended: true },
  up: { vk: 0x26, extended: true },
  down: { vk: 0x28, extended: true },
  left: { vk: 0x25, extended: true },
  right: { vk: 0x27, extended: true },
  arrowup: { vk: 0x26, extended: true },
  arrowdown: { vk: 0x28, extended: true },
  arrowleft: { vk: 0x25, extended: true },
  arrowright: { vk: 0x27, extended: true },
  home: { vk: 0x24, extended: true },
  end: { vk: 0x23, extended: true },
  pageup: { vk: 0x21, extended: true },
  pgup: { vk: 0x21, extended: true },
  pagedown: { vk: 0x22, extended: true },
  pgdn: { vk: 0x22, extended: true },
  f1: { vk: 0x70, extended: false },
  f2: { vk: 0x71, extended: false },
  f3: { vk: 0x72, extended: false },
  f4: { vk: 0x73, extended: false },
  f5: { vk: 0x74, extended: false },
  f6: { vk: 0x75, extended: false },
  f7: { vk: 0x76, extended: false },
  f8: { vk: 0x77, extended: false },
  f9: { vk: 0x78, extended: false },
  f10: { vk: 0x79, extended: false },
  f11: { vk: 0x7a, extended: false },
  f12: { vk: 0x7b, extended: false },
  "-": { vk: 0xbd, extended: false },
  "=": { vk: 0xbb, extended: false },
  "[": { vk: 0xdb, extended: false },
  "]": { vk: 0xdd, extended: false },
  "\\": { vk: 0xdc, extended: false },
  ";": { vk: 0xba, extended: false },
  "'": { vk: 0xde, extended: false },
  "`": { vk: 0xc0, extended: false },
  ",": { vk: 0xbc, extended: false },
  ".": { vk: 0xbe, extended: false },
  "/": { vk: 0xbf, extended: false },
};

const SHIFTED_SYMBOL_KEYS: Record<string, KeyStroke> = {
  "!": { vk: 0x31, extended: false },
  "@": { vk: 0x32, extended: false },
  "#": { vk: 0x33, extended: false },
  $: { vk: 0x34, extended: false },
  "%": { vk: 0x35, extended: false },
  "^": { vk: 0x36, extended: false },
  "&": { vk: 0x37, extended: false },
  "*": { vk: 0x38, extended: false },
  "(": { vk: 0x39, extended: false },
  ")": { vk: 0x30, extended: false },
  _: { vk: 0xbd, extended: false },
  "{": { vk: 0xdb, extended: false },
  "}": { vk: 0xdd, extended: false },
  "|": { vk: 0xdc, extended: false },
  ":": { vk: 0xba, extended: false },
  '"': { vk: 0xde, extended: false },
  "<": { vk: 0xbc, extended: false },
  ">": { vk: 0xbe, extended: false },
  "?": { vk: 0xbf, extended: false },
  "~": { vk: 0xc0, extended: false },
};

export const KEY_NAMES = [
  "ctrl", "control", "shift", "alt", "win", "meta",
  "enter", "return", "tab", "esc", "escape", "space", "backspace",
  "delete", "del", "insert", "ins", "up", "down", "left", "right",
  "home", "end", "pageup", "pgup", "pagedown", "pgdn",
  "f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12",
  "a-z", "0-9", "-", "=", "[", "]", "\\", ";", "'", "`", ",", ".", "/",
  "!", "@", "#", "$", "%", "^", "&", "*", "(", ")", "_", "{", "}", "|", ":", '"', "<", ">", "?", "~",
] as const;

function singleKeyStroke(part: string): KeyStroke | null {
  if (part.length === 1) {
    if (part >= "a" && part <= "z") return { vk: part.toUpperCase().charCodeAt(0), extended: false };
    if (part >= "0" && part <= "9") return { vk: part.charCodeAt(0), extended: false };
  }
  return NAMED_KEYS[part] ?? null;
}

export function parseKeyCombo(combo: string): ParsedKeyCombo {
  const raw = typeof combo === "string" ? combo.trim() : "";
  if (raw === "") throw new Error("computer: key combo is required");
  const parts = raw.split("+").map((part) => part.trim().toLowerCase());
  if (parts.some((part) => part === "")) {
    throw new Error(`computer: invalid key combo "${combo}"`);
  }
  const modifiers: KeyStroke[] = [];
  const seen = new Set<number>();
  let main: KeyStroke | null = null;
  for (const part of parts) {
    const modifier = MODIFIER_KEYS[part];
    if (modifier !== undefined) {
      if (!seen.has(modifier.vk)) {
        seen.add(modifier.vk);
        modifiers.push(modifier);
      }
      continue;
    }
    const shifted = SHIFTED_SYMBOL_KEYS[part];
    const key = shifted ?? singleKeyStroke(part);
    if (key === null) {
      throw new Error(
        `computer: unknown key "${part}" in combo "${combo}"; valid names: ${KEY_NAMES.join(", ")}`,
      );
    }
    if (shifted !== undefined) {
      const shift = MODIFIER_KEYS["shift"]!;
      if (!seen.has(shift.vk)) {
        seen.add(shift.vk);
        modifiers.push(shift);
      }
    }
    if (main !== null) {
      throw new Error(
        `computer: key combo "${combo}" must have a single main key (e.g. ctrl+shift+s)`,
      );
    }
    main = key;
  }
  if (main === null && modifiers.length === 0) {
    throw new Error(`computer: invalid key combo "${combo}"`);
  }
  return { modifiers, key: main };
}
