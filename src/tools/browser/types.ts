export const DEFAULT_TIMEOUT_MS = 30_000;
/** Navigation floors: a cold daemon/Chromium launch exceeds the generic 30s. */
export const OPEN_TIMEOUT_MS = 60_000;
export const FIRST_OPEN_TIMEOUT_MS = 120_000;
export const MAX_EXTRACT_CHARS = 15_000;
/** Tabs alive at once: every run owns one, and the least recently used goes first. */
export const MAX_PAGES = 10;
/** A tab nobody touched for this long closes and goes dormant, keeping its URL. */
export const IDLE_PAGE_MS = 30 * 60_000;
/** How long a dormant tab's URL is kept for its next use. */
export const DORMANT_PAGE_MS = 24 * 60 * 60_000;
export const SWEEP_MS = 10 * 60_000;
export const MAIN_RUN = "main";
export const MAX_ACT_STEPS = 12;
export const MAX_REFS = 60;

export const WEB_URL_RE = /^https?:\/\//i;

/** A ref belongs to one `find`; it is a selector plus the frame it came from. */
export interface RefTarget {
  selector: string;
  frameIndex: number;
  label: string;
  protected?: boolean;
}

export interface FoundRef {
  ref: string;
  tag: string;
  role: string;
  label: string;
  value?: string;
  selector: string;
  frame?: number;
  hidden?: boolean;
  protected?: boolean;
  disabled?: boolean;
  checked?: boolean;
}

export interface FindResult {
  url: string;
  title: string;
  refs: FoundRef[];
  truncated: boolean;
}

export type ActVerb =
  | "click"
  | "fill"
  | "select"
  | "upload"
  | "press"
  | "scroll"
  | "back"
  | "hover";

export interface ActStep {
  do: ActVerb;
  ref?: string;
  selector?: string;
  value?: string;
  at?: { x: number; y: number };
  amount?: number;
  dialog?: "accept" | "dismiss";
  dialogText?: string;
}

export interface ActStepResult {
  do: ActVerb;
  ok: boolean;
  value?: string;
  protected?: boolean;
  dialog?: { type: string; message: string; accepted: boolean };
  error?: string;
}
