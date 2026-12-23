export type UpdateState = "idle" | "downloading" | "ready" | "applying" | "failed";

export interface UpdateStatus {
  current: string;
  latest: string | null;
  available: boolean;
  notes?: string;
  canUpdate: boolean;
  state: UpdateState;
  /** Applying waits for the turn in progress. */
  busy?: boolean;
  error?: string;
  errorCode?: string;
  checkedAt?: string;
}

export interface UpdateScene {
  /** Point the lightning struck; null when the update did not start from this window. */
  x: number | null;
  y: number | null;
  accent: string;
  dark: boolean;
}

export interface UpdateCover {
  start: (scene: UpdateScene) => void;
  hold: (picture: string) => Promise<void>;
  reveal: () => Promise<void>;
}

declare global {
  interface Window {
    kouCover?: UpdateCover;
  }
}
