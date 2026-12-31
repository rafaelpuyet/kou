export type DictationCommand = "start" | "stop" | "retry" | "recover";

export type DictationPhase =
  | "idle"
  | "starting"
  | "recording"
  | "transcribing"
  | "review"
  | "sending"
  | "done"
  | "error"
  | "failed";

const PHASES: ReadonlySet<string> = new Set([
  "idle",
  "starting",
  "recording",
  "transcribing",
  "review",
  "sending",
  "done",
  "error",
  "failed",
]);

export function isDictationPhase(value: unknown): value is DictationPhase {
  return typeof value === "string" && PHASES.has(value);
}
