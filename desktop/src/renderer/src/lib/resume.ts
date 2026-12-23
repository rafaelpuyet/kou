import type { AppView } from "../store/app";

const KEY = "kou.resume";

export interface ResumePoint {
  view: AppView;
  settingsSection: string | null;
  sessions: Record<string, string | null>;
}

/** Remembers where the person is for the page that replaces this one. */
export function saveResumePoint(point: ResumePoint): void {
  try {
    window.sessionStorage.setItem(KEY, JSON.stringify(point));
  } catch {
    // The new page opens in its usual place.
  }
}

function takeResumePoint(): ResumePoint | null {
  try {
    const raw = window.sessionStorage.getItem(KEY);
    window.sessionStorage.removeItem(KEY);
    return raw ? (JSON.parse(raw) as ResumePoint) : null;
  } catch {
    return null;
  }
}

export const resumePoint = takeResumePoint();
