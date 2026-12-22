import { z } from "zod";

const MAX_TYPE_CHARS = 5000;
export const MAX_WAIT_MS = 10_000;
export const DEFAULT_WAIT_MS = 1000;
const MAX_ACTIONS = 20;
export const DEFAULT_DRAG_MS = 200;
export const DRAG_STEP_MS = 16;
export const DOUBLE_CLICK_GAP_MS = 80;

function abortError(): Error {
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  (err as { code?: string }).code = "ABORT_ERR";
  return err;
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) throw abortError();
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) return Promise.reject(abortError());
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const ButtonSchema = z.enum(["left", "right", "middle"]);
const KeysSchema = z
  .array(z.string().min(1).max(40))
  .min(1)
  .max(6)
  .describe("Key names held during the action, e.g. [\"CTRL\"] or [\"SHIFT\"]");

const PointSchema = z.object({
  x: z.number().int(),
  y: z.number().int(),
});

const ClickSchema = z.object({
  type: z.literal("click"),
  x: z.number().int().optional().describe("X pixel coordinate of the last screenshot (origin top-left)"),
  y: z.number().int().optional().describe("Y pixel coordinate of the last screenshot (origin top-left)"),
  button: ButtonSchema.optional().describe("Mouse button (default left)"),
  keys: KeysSchema.optional(),
});

const DoubleClickSchema = z.object({
  type: z.literal("double_click"),
  x: z.number().int().optional().describe("X pixel coordinate of the last screenshot (origin top-left)"),
  y: z.number().int().optional().describe("Y pixel coordinate of the last screenshot (origin top-left)"),
  button: ButtonSchema.optional().describe("Mouse button (default left)"),
  keys: KeysSchema.optional(),
});

const DragSchema = z.object({
  type: z.literal("drag"),
  path: z
    .array(PointSchema)
    .min(2)
    .max(200)
    .optional()
    .describe("Points to drag through, from start to end (OpenAI style)"),
  fromX: z.number().int().optional().describe("Start X pixel coordinate when path is omitted"),
  fromY: z.number().int().optional().describe("Start Y pixel coordinate when path is omitted"),
  toX: z.number().int().optional().describe("End X pixel coordinate when path is omitted"),
  toY: z.number().int().optional().describe("End Y pixel coordinate when path is omitted"),
  button: ButtonSchema.optional().describe("Mouse button (default left)"),
  durationMs: z
    .number()
    .int()
    .min(0)
    .max(10_000)
    .optional()
    .describe("Duration in milliseconds (default 200)"),
});

const MoveSchema = z.object({
  type: z.literal("move"),
  x: z.number().int().describe("X pixel coordinate of the last screenshot (origin top-left)"),
  y: z.number().int().describe("Y pixel coordinate of the last screenshot (origin top-left)"),
});

const ScrollSchema = z.object({
  type: z.literal("scroll"),
  x: z.number().int().optional().describe("X pixel coordinate to scroll at (default: cursor position)"),
  y: z.number().int().optional().describe("Y pixel coordinate to scroll at (default: cursor position)"),
  deltaY: z.number().int().optional().describe("Vertical wheel notches, positive scrolls up and negative down (clamped to ±20)"),
  dy: z.number().int().optional().describe("Alias for deltaY"),
  scroll_y: z.number().int().optional().describe("Alias for deltaY"),
  deltaX: z.number().int().optional().describe("Horizontal wheel notches, positive scrolls right and negative left (clamped to ±20)"),
  scroll_x: z.number().int().optional().describe("Alias for deltaX"),
});

const KeypressSchema = z.object({
  type: z.literal("keypress"),
  keys: z
    .array(z.string().min(1).max(40))
    .min(1)
    .max(6)
    .optional()
    .describe("Keys pressed together, e.g. [\"CTRL\", \"C\"] or [\"ENTER\"]"),
  combo: z
    .string()
    .min(1)
    .max(100)
    .optional()
    .describe("Single combo such as ctrl+c, ctrl+shift+s, alt+f4, enter, tab, esc, f5, win, arrows"),
});

const TypeSchema = z.object({
  type: z.literal("type"),
  text: z.string().min(1).max(MAX_TYPE_CHARS).describe("Unicode text to type into the focused control"),
});

const WaitSchema = z.object({
  type: z.literal("wait"),
  ms: z.number().int().min(0).max(MAX_WAIT_MS).optional().describe("Milliseconds to wait (default 1000, max 10000)"),
});

const ScreenshotSchema = z.object({
  type: z.literal("screenshot"),
});

const ComputerActionSchema = z.discriminatedUnion("type", [
  ClickSchema,
  DoubleClickSchema,
  DragSchema,
  MoveSchema,
  ScrollSchema,
  KeypressSchema,
  TypeSchema,
  WaitSchema,
  ScreenshotSchema,
]);

export const ComputerToolInput = z.object({
  actions: z
    .array(ComputerActionSchema)
    .min(1)
    .max(MAX_ACTIONS)
    .describe("Actions to run in order; a screenshot is captured after the last one"),
});

export type ComputerInput = z.infer<typeof ComputerToolInput>;
export type ComputerAction = z.infer<typeof ComputerActionSchema>;
export type ClickAction = z.infer<typeof ClickSchema> | z.infer<typeof DoubleClickSchema>;
export type DragAction = z.infer<typeof DragSchema>;
export type KeypressAction = z.infer<typeof KeypressSchema>;
