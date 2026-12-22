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
