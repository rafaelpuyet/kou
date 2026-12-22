import type { DictationCommand, DictationPhase } from "../shared/dictation";

export const DICTATION_WIDTH = 480;
export const DICTATION_HEIGHT = 76;
export const DICTATION_REVIEW_MAX_HEIGHT = 240;
export const DICTATION_BOTTOM_MARGIN = 16;
export const DICTATION_TOGGLE_DEBOUNCE_MS = 250;
export const DICTATION_DONE_HIDE_MS = 1200;
export const DICTATION_ERROR_HIDE_MS = 3200;
export const DICTATION_FOCUS_RETURN_MS = 120;

export interface DictationWorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Places the widget at the bottom center of the monitor where the user is working. */
export function dictationBounds(
  workArea: DictationWorkArea,
  height = DICTATION_HEIGHT,
): DictationWorkArea {
  return {
    x: workArea.x + Math.floor((workArea.width - DICTATION_WIDTH) / 2),
    y: workArea.y + workArea.height - height - DICTATION_BOTTOM_MARGIN,
    width: DICTATION_WIDTH,
    height,
  };
}

export function clampDictationHeight(height: number): number {
  return Math.max(DICTATION_HEIGHT, Math.min(DICTATION_REVIEW_MAX_HEIGHT, Math.round(height)));
}

export type DictationToggle = DictationCommand | "ignore";

/** What the global shortcut does for the last phase reported by the widget. */
export function dictationToggleCommand(phase: DictationPhase): DictationToggle {
  if (phase === "recording" || phase === "starting") return "stop";
  if (phase === "transcribing" || phase === "review" || phase === "sending") return "ignore";
  if (phase === "failed") return "retry";
  return "start";
}

/** Delay before hiding the widget by itself; null keeps it on screen. */
export function dictationAutoHideMs(phase: DictationPhase): number | null {
  if (phase === "done") return DICTATION_DONE_HIDE_MS;
  if (phase === "error") return DICTATION_ERROR_HIDE_MS;
  if (phase === "idle") return 0;
  return null;
}
