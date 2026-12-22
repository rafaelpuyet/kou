import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { ToolContext } from "../context/context.js";
import { assertWithinRoots, pathFrom } from "../paths.js";

export const BrowserAction = z.enum([
  "search",
  "open",
  "read",
  "ask",
  "find",
  "act",
  "tabs",
  "shot",
  "eval",
  "handoff",
]);

export const ActVerbSchema = z.enum([
  "click",
  "fill",
  "select",
  "upload",
  "press",
  "scroll",
  "back",
  "hover",
]);

export const ActStepSchema = z.object({
  do: ActVerbSchema,
  ref: z.string().optional().describe("Ref from find, e.g. e3"),
  selector: z.string().optional().describe("CSS selector when there is no ref"),
  value: z.string().optional().describe("Text, option, file path or key for this step"),
  at: z
    .object({ x: z.number(), y: z.number() })
    .optional()
    .describe("Coordinates for a click or wheel"),
  amount: z.number().int().optional().describe("Pixels for scroll"),
  dialog: z
    .enum(["accept", "dismiss"])
    .optional()
    .describe("Answer a confirm raised by this click"),
  dialogText: z.string().optional().describe("Text for an accepted prompt"),
});

export const ANSWER_RULES =
  'Answer only from the text below. Return JSON: {"answer": string, "quotes": string[]} with 1-3 ' +
  "literal quotes copied from the text that support the answer. If the answer is absent, answer null " +
  "and quotes []. ";

export function parseAnswer(raw: string): { answer: string | null; quotes: string[] } {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?/i, "")
    .replace(/```$/, "")
    .trim();
  try {
    const parsed = JSON.parse(cleaned) as { answer?: unknown; quotes?: unknown };
    const quotes = Array.isArray(parsed.quotes)
      ? parsed.quotes.filter((quote): quote is string => typeof quote === "string")
      : [];
    return {
      answer:
        typeof parsed.answer === "string" && parsed.answer.trim() !== ""
          ? parsed.answer.trim()
          : null,
      quotes,
    };
  } catch {
    return { answer: null, quotes: [] };
  }
}

export async function saveShot(ctx: ToolContext, buffer: Buffer): Promise<string> {
  const dir = join(ctx.dataDir, "scratch", "screenshots");
  await mkdir(dir, { recursive: true });
  const path = join(dir, `shot-${Date.now()}.png`);
  await writeFile(path, buffer);
  return path;
}

export function requireUrl(value: string | undefined, action: string): string {
  if (value === undefined || value.trim() === "")
    throw new Error(`browser '${action}' requires url`);
  return value;
}

export function uploadPath(ctx: ToolContext, value: string): string {
  const abs = pathFrom(resolve(ctx.dataDir), value);
  return assertWithinRoots(abs, ctx.readableRoots, "readable");
}
