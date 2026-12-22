import { translateNow } from "../../i18n";

export class ApiError extends Error {
  status: number;
  code: string;
  retryAfterSeconds?: number;
  lockoutUntil?: number;

  constructor(
    status: number,
    message: string,
    details: { code?: string; retryAfterSeconds?: number; lockoutUntil?: number } = {},
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = details.code ?? "";
    this.retryAfterSeconds = details.retryAfterSeconds;
    this.lockoutUntil = details.lockoutUntil;
  }
}

export class UploadCancelled extends Error {
  constructor() {
    super(translateNow("error.uploadCancelled"));
    this.name = "UploadCancelled";
  }
}

export class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}

export interface ApiTimeouts {
  call: number;
  download: number;
  uploadFloor: number;
  uploadCeiling: number;
  longPollMargin: number;
}

export const defaultTimeouts: ApiTimeouts = {
  call: 20_000,
  download: 45_000,
  uploadFloor: 60_000,
  uploadCeiling: 600_000,
  longPollMargin: 20_000,
};

export interface ApiOptions {
  baseUrl: string;
  token?: string;
  onUnauthorized?: () => void;
  timeouts?: Partial<ApiTimeouts>;
  scope?: string;
}

export interface RequestOptions {
  query?: Record<string, string | number | undefined>;
  json?: unknown;
  bytes?: Uint8Array;
  form?: FormData;
  headers?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  auth?: boolean;
}
