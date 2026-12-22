import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { clampScrollNotches, COMPUTER_UNAVAILABLE_MESSAGE, MAX_SCROLL_NOTCHES } from "./backend.js";
import type { ComputerBackend, MouseButton } from "./backend.js";
import { parseKeyCombo, type KeyStroke, type ParsedKeyCombo } from "./keys.js";
import { typeText } from "./type-text.js";
import {
  DEFAULT_DRAG_MS,
  DEFAULT_WAIT_MS,
  DOUBLE_CLICK_GAP_MS,
  DRAG_STEP_MS,
  MAX_WAIT_MS,
  sleep,
  throwIfAborted,
} from "./schemas.js";
import type { ClickAction, ComputerAction, ComputerInput, DragAction, KeypressAction } from "./schemas.js";

export function assertComputerAvailable(backend: ComputerBackend): void {
  if (backend.platform !== "win32") {
    throw new Error(`${COMPUTER_UNAVAILABLE_MESSAGE} (platform: ${backend.platform})`);
  }
  if (!backend.available()) {
    throw new Error(
      `${COMPUTER_UNAVAILABLE_MESSAGE} (no interactive desktop or GDI display is available)`,
    );
  }
}

function validateCoordinate(label: string, value: unknown, limit: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
    throw new Error(`computer: ${label} must be an integer pixel coordinate`);
  }
  if (value < 0 || value >= limit) {
    throw new Error(
      `computer: ${label} ${value} is out of bounds for the primary screen (valid: 0..${limit - 1})`,
    );
  }
  return value;
}

function requiredPoint(
  input: { x?: number; y?: number; fromX?: number; fromY?: number; toX?: number; toY?: number },
  xKey: "x" | "fromX" | "toX",
  yKey: "y" | "fromY" | "toY",
  width: number,
  height: number,
  action: string,
): { x: number; y: number } {
  const rawX = input[xKey];
  const rawY = input[yKey];
  if (rawX === undefined || rawY === undefined) {
    throw new Error(`computer: ${action} requires ${xKey} and ${yKey}`);
  }
  return {
    x: validateCoordinate(`${xKey}`, rawX, width),
    y: validateCoordinate(`${yKey}`, rawY, height),
  };
}

function optionalPoint(
  input: { x?: number; y?: number },
  width: number,
  height: number,
  action: string,
): { x: number; y: number } | null {
  if (input.x === undefined && input.y === undefined) return null;
  if (input.x === undefined || input.y === undefined) {
    throw new Error(
      `computer: ${action} requires both x and y, or neither to use the current cursor position`,
    );
  }
  return {
    x: validateCoordinate("x", input.x, width),
    y: validateCoordinate("y", input.y, height),
  };
}

function resolveButton(value: unknown): MouseButton {
  if (value === undefined) return "left";
  if (value === "left" || value === "right" || value === "middle") return value;
  throw new Error("computer: button must be left, right or middle");
}

function sendCombo(backend: ComputerBackend, parsed: ParsedKeyCombo): void {
  const pressed: KeyStroke[] = [];
  try {
    for (const modifier of parsed.modifiers) {
      backend.key(modifier.vk, true, modifier.extended);
      pressed.push(modifier);
    }
    if (parsed.key !== null) {
      backend.key(parsed.key.vk, true, parsed.key.extended);
      backend.key(parsed.key.vk, false, parsed.key.extended);
    }
  } finally {
    for (let i = pressed.length - 1; i >= 0; i -= 1) {
      const modifier = pressed[i]!;
      backend.key(modifier.vk, false, modifier.extended);
    }
  }
}

/** Holds modifier keys (and any main key) down; returns the strokes to release in reverse. */
function pressHeldKeys(backend: ComputerBackend, keys: readonly string[]): KeyStroke[] {
  const pressed: KeyStroke[] = [];
  try {
    for (const key of keys) {
      const parsed = parseKeyCombo(key);
      for (const modifier of parsed.modifiers) {
        backend.key(modifier.vk, true, modifier.extended);
        pressed.push(modifier);
      }
      if (parsed.key !== null) {
        backend.key(parsed.key.vk, true, parsed.key.extended);
        pressed.push(parsed.key);
      }
    }
    return pressed;
  } catch (error) {
    releaseHeldKeys(backend, pressed);
    throw error;
  }
}

function releaseHeldKeys(backend: ComputerBackend, pressed: readonly KeyStroke[]): void {
  for (let i = pressed.length - 1; i >= 0; i -= 1) {
    const stroke = pressed[i]!;
    backend.key(stroke.vk, false, stroke.extended);
  }
}

export async function saveScreenshot(dataDir: string, buffer: Buffer): Promise<string> {
  const dir = join(dataDir, "scratch", "screenshots");
  await mkdir(dir, { recursive: true });
  const path = join(dir, `shot-${Date.now()}.png`);
  await writeFile(path, buffer);
  return path;
}

function pointAlong(points: readonly { x: number; y: number }[], t: number): { x: number; y: number } {
  if (points.length === 1) return points[0]!;
  const lengths: number[] = [];
  let total = 0;
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    lengths.push(length);
    total += length;
  }
  if (total === 0) return points[points.length - 1]!;
  let remaining = Math.max(0, Math.min(1, t)) * total;
  for (let i = 0; i < lengths.length; i += 1) {
    const length = lengths[i]!;
    if (remaining <= length || i === lengths.length - 1) {
      const a = points[i]!;
      const b = points[i + 1]!;
      const ratio = length === 0 ? 0 : Math.min(1, remaining / length);
      return {
        x: Math.round(a.x + (b.x - a.x) * ratio),
        y: Math.round(a.y + (b.y - a.y) * ratio),
      };
    }
    remaining -= length;
  }
  return points[points.length - 1]!;
}

async function runClick(
  backend: ComputerBackend,
  action: ClickAction,
  count: 1 | 2,
  abort?: AbortSignal,
): Promise<Record<string, unknown>> {
  const { width, height } = backend.screenSize();
  const point = optionalPoint(action, width, height, action.type);
  const button = resolveButton(action.button);
  throwIfAborted(abort);
  const held = pressHeldKeys(backend, action.keys ?? []);
  try {
    if (point !== null) backend.moveTo(point.x, point.y);
    const resolved = point ?? backend.cursorPosition();
    for (let i = 0; i < count; i += 1) {
      throwIfAborted(abort);
      backend.button(button, true);
      backend.button(button, false);
      if (i < count - 1) await sleep(DOUBLE_CLICK_GAP_MS, abort);
    }
    return {
      type: action.type,
      x: resolved.x,
      y: resolved.y,
      button,
      ...(count > 1 ? { count } : {}),
      ...(action.keys !== undefined ? { keys: action.keys } : {}),
    };
  } finally {
    releaseHeldKeys(backend, held);
  }
}

async function runDrag(
  backend: ComputerBackend,
  action: DragAction,
  abort?: AbortSignal,
): Promise<Record<string, unknown>> {
  const { width, height } = backend.screenSize();
  let points: Array<{ x: number; y: number }>;
  if (action.path !== undefined) {
    points = action.path.map((point, index) => ({
      x: validateCoordinate(`path[${index}].x`, point.x, width),
      y: validateCoordinate(`path[${index}].y`, point.y, height),
    }));
  } else {
    const from = requiredPoint(action, "fromX", "fromY", width, height, "drag");
    const to = requiredPoint(action, "toX", "toY", width, height, "drag");
    points = [from, to];
  }
  const button = resolveButton(action.button);
  const durationMs = action.durationMs ?? DEFAULT_DRAG_MS;
  if (!Number.isInteger(durationMs) || durationMs < 0 || durationMs > 10_000) {
    throw new Error("computer: drag durationMs must be an integer between 0 and 10000");
  }
  const from = points[0]!;
  const to = points[points.length - 1]!;
  throwIfAborted(abort);
  backend.moveTo(from.x, from.y);
  backend.button(button, true);
  try {
    const steps = durationMs === 0 ? 1 : Math.max(1, Math.round(durationMs / DRAG_STEP_MS));
    const stepDelay = durationMs === 0 ? 0 : durationMs / steps;
    if (durationMs === 0) {
      for (const point of points.slice(1)) backend.moveTo(point.x, point.y);
    } else {
      for (let i = 1; i <= steps; i += 1) {
        throwIfAborted(abort);
        const position = pointAlong(points, i / steps);
        backend.moveTo(position.x, position.y);
        if (i < steps) await sleep(stepDelay, abort);
      }
    }
  } finally {
    backend.button(button, false);
  }
  return {
    type: "drag",
    fromX: from.x,
    fromY: from.y,
    toX: to.x,
    toY: to.y,
    button,
    durationMs,
    ...(action.path !== undefined ? { points: points.length } : {}),
  };
}

export async function runAction(
  action: ComputerAction,
  backend: ComputerBackend,
  abort?: AbortSignal,
): Promise<Record<string, unknown>> {
  throwIfAborted(abort);
  switch (action.type) {
    case "click":
      return runClick(backend, action, 1, abort);
    case "double_click":
      return runClick(backend, action, 2, abort);
    case "drag":
      return runDrag(backend, action, abort);
    case "move": {
      const { width, height } = backend.screenSize();
      const point = requiredPoint(action, "x", "y", width, height, "move");
      backend.moveTo(point.x, point.y);
      return { type: "move", x: point.x, y: point.y };
    }
    case "scroll": {
      const rawY = action.deltaY ?? action.dy ?? action.scroll_y;
      if (rawY === undefined) throw new Error("computer: scroll requires deltaY (or scroll_y)");
      if (typeof rawY !== "number" || !Number.isInteger(rawY)) {
        throw new Error("computer: deltaY must be an integer number of wheel notches");
      }
      const rawX = action.deltaX ?? action.scroll_x ?? 0;
      if (typeof rawX !== "number" || !Number.isInteger(rawX)) {
        throw new Error("computer: deltaX must be an integer number of wheel notches");
      }
      const deltaY = clampScrollNotches(rawY);
      const deltaX = clampScrollNotches(rawX);
      const { width, height } = backend.screenSize();
      const point = optionalPoint(action, width, height, "scroll");
      if (point !== null) backend.moveTo(point.x, point.y);
      if (deltaX !== 0 || deltaY !== 0) backend.wheel(deltaX, deltaY);
      return {
        type: "scroll",
        deltaX,
        deltaY,
        maxNotches: MAX_SCROLL_NOTCHES,
        ...(point !== null ? { x: point.x, y: point.y } : {}),
      };
    }
    case "keypress": {
      const keypress: KeypressAction = action;
      const combo =
        keypress.combo ?? (keypress.keys !== undefined ? keypress.keys.join("+") : "");
      if (combo.trim() === "") {
        throw new Error("computer: keypress requires keys or combo");
      }
      const parsed = parseKeyCombo(combo);
      sendCombo(backend, parsed);
      return {
        type: "keypress",
        ...(keypress.keys !== undefined ? { keys: keypress.keys } : { combo }),
      };
    }
    case "type": {
      const chars = await typeText(backend, action.text, abort);
      return { type: "type", chars };
    }
    case "wait": {
      const ms = action.ms ?? DEFAULT_WAIT_MS;
      if (!Number.isInteger(ms) || ms < 0 || ms > MAX_WAIT_MS) {
        throw new Error(`computer: wait requires ms as an integer between 0 and ${MAX_WAIT_MS}`);
      }
      await sleep(ms, abort);
      return { type: "wait", ms };
    }
    case "screenshot":
      return { type: "screenshot" };
    default:
      throw new Error(`computer: unknown action "${String((action as { type?: unknown }).type)}"`);
  }
}

function summarizeAction(action: ComputerAction): Record<string, unknown> {
  switch (action.type) {
    case "type":
      return { type: "type", chars: action.text.length };
    case "drag":
      return {
        type: "drag",
        ...(action.path !== undefined
          ? { points: action.path.length }
          : { fromX: action.fromX, fromY: action.fromY, toX: action.toX, toY: action.toY }),
        ...(action.button !== undefined ? { button: action.button } : {}),
        ...(action.durationMs !== undefined ? { durationMs: action.durationMs } : {}),
      };
    case "click":
    case "double_click":
      return {
        type: action.type,
        ...(action.x !== undefined ? { x: action.x } : {}),
        ...(action.y !== undefined ? { y: action.y } : {}),
        ...(action.button !== undefined ? { button: action.button } : {}),
        ...(action.keys !== undefined ? { keys: action.keys } : {}),
      };
    case "move":
      return { type: "move", x: action.x, y: action.y };
    case "scroll":
      return {
        type: "scroll",
        ...(action.x !== undefined ? { x: action.x } : {}),
        ...(action.y !== undefined ? { y: action.y } : {}),
        ...(action.deltaX !== undefined ? { deltaX: action.deltaX } : {}),
        ...(action.deltaY !== undefined ? { deltaY: action.deltaY } : {}),
        ...(action.dy !== undefined ? { dy: action.dy } : {}),
        ...(action.scroll_x !== undefined ? { scroll_x: action.scroll_x } : {}),
        ...(action.scroll_y !== undefined ? { scroll_y: action.scroll_y } : {}),
      };
    case "keypress":
      return {
        type: "keypress",
        ...(action.keys !== undefined ? { keys: action.keys } : {}),
        ...(action.combo !== undefined ? { combo: action.combo } : {}),
      };
    case "wait":
      return { type: "wait", ...(action.ms !== undefined ? { ms: action.ms } : {}) };
    case "screenshot":
      return { type: "screenshot" };
  }
}

export function auditArgs(input: ComputerInput): Record<string, unknown> {
  return { actions: input.actions.map(summarizeAction) };
}
