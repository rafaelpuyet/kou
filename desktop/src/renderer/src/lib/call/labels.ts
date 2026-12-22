
export function formatCallElapsed(startedAt: number | null, now = Date.now()): string {
  if (!startedAt) return "00:00";
  const total = Math.max(0, Math.floor((now - startedAt) / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export interface CallOriginLabels {
  routine: string;
  notification: string;
  kou: string;
}

export function callOriginText(kind: string, title: string, labels: CallOriginLabels): string {
  const mapped =
    kind === "routine"
      ? labels.routine
      : kind === "notification"
        ? labels.notification
        : kind === "user" || kind === "agent"
          ? labels.kou
          : "";
  const clean = title.trim();
  if (!mapped) return clean;
  if (!clean || mapped === labels.kou) return mapped;
  return `${mapped} · ${clean}`;
}
