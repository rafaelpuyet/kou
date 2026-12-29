import { log } from "../../logger.js";
import { validateView } from "../rules.js";
import { approvalDesign, type ApprovalDesign } from "./approval-card.js";
import { DESIGN_ICONS } from "./icons.js";
import { APPROVAL_DESIGNER, WIDGET_DESIGNER } from "./prompts.js";

export type { ApprovalDesign };

export interface ApprovalBrief {
  tool: string;
  description?: string;
  args: unknown;
  /** The last thing the person asked for: the language and the reason of the call. */
  request?: string;
}

/** Runs one answer of the profile's model. `accept` decides whether it serves; the backup model gets its turn when it does not. */
export type AskDesigner = <T>(system: string, content: string, accept: (answer: string) => T | null, signal?: AbortSignal) => Promise<T | null>;

export interface Designer {
  approval(brief: ApprovalBrief, signal?: AbortSignal): Promise<ApprovalDesign | null>;
  widget(title: string, brief: string, signal?: AbortSignal): Promise<string | null>;
}

/** Long values are only sampled for the designer: the card gets them whole. */
const SAMPLE_CHARS = 1_500;
const sample = (_key: string, value: unknown): unknown =>
  typeof value === "string" && value.length > SAMPLE_CHARS ? `${value.slice(0, SAMPLE_CHARS)}… (${value.length} characters)` : value;

/** The closing mark cannot be forged from inside. */
const data = (text: string): string => `<data>\n${text.replace(/<(\/?)data>/gi, "<$1 data>")}\n</data>`;

const WIDGET_PROMPT = WIDGET_DESIGNER.replace("{{icons}}", Object.keys(DESIGN_ICONS).join(", "));

export function widgetCode(answer: string, title = "widget"): string | null {
  const start = answer.search(/<(?:style|div|section|article|main|figure|svg|link)\b/i);
  const end = answer.lastIndexOf(">");
  if (start < 0 || end <= start) return null;
  const code = answer.slice(start, end + 1).replace(/<i data-icon="([a-z]+)"([^<>]*)>\s*<\/i>/gi, (_all, name: string, rest: string) => {
    const shape = DESIGN_ICONS[name.toLowerCase()];
    return shape === undefined ? "" : `<i${rest}><svg viewBox="0 0 256 256" width="1em" height="1em" fill="currentColor" aria-hidden="true"><path d="${shape}"/></svg></i>`;
  });
  // An answer cut short leaves its last block open.
  const closed = ["style", "script"].every((tag) => (code.match(new RegExp(`<${tag}\\b`, "gi"))?.length ?? 0) === (code.match(new RegExp(`</${tag}>`, "gi"))?.length ?? 0));
  return closed && validateView({ title, code }) === undefined ? code : null;
}

export function createDesigner(ask: AskDesigner): Designer {
  const quietly = async <T>(what: string, run: () => Promise<T | null>): Promise<T | null> => {
    try {
      return await run();
    } catch (err) {
      log.info(`[designer] ${what} not drawn: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };
  return {
    approval: (brief, signal) => quietly("approval", () => {
      const { args, request, ...tool } = brief;
      const content = `${data(JSON.stringify({ ...tool, arguments: args }, sample, 1))}\n\nThe person last said:\n${data((request ?? "").slice(-SAMPLE_CHARS))}`;
      return ask(APPROVAL_DESIGNER, content, (answer) => approvalDesign(answer, args), signal);
    }),
    widget: (title, brief, signal) => quietly("widget", () =>
      ask(WIDGET_PROMPT, `Title: ${title}\n\n${data(brief)}`, (answer) => widgetCode(answer, title), signal)),
  };
}
