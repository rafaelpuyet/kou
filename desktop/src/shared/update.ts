export type UpdateState = "idle" | "downloading" | "ready" | "applying" | "failed";

export interface UpdateStatus {
  current: string;
  latest: string | null;
  available: boolean;
  notes?: string;
  canUpdate: boolean;
  state: UpdateState;
  error?: string;
  errorCode?: string;
  checkedAt?: string;
}
