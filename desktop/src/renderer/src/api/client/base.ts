import { translateNow } from "../../i18n";
import { apiErrorText } from "../../lib/serverText";
import { ApiError, TimeoutError, defaultTimeouts, type ApiOptions, type ApiTimeouts, type RequestOptions } from "./errors";

export class KouApiBase {
  readonly baseUrl: string;
  readonly token: string;
  readonly scope: string;
  protected readonly timeouts: ApiTimeouts;
  private readonly onUnauthorized?: () => void;
  private unpaired = false;
  protected readonly mediaCache = new Map<string, Uint8Array>();

  constructor(options: ApiOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token ?? "";
    this.scope = options.scope ?? this.baseUrl;
    this.timeouts = { ...defaultTimeouts, ...options.timeouts };
    this.onUnauthorized = options.onUnauthorized;
  }

  get isUnpaired(): boolean {
    return this.unpaired;
  }

  protected uri(path: string, query?: Record<string, string | number | undefined>): string {
    const url = new URL(`${this.baseUrl}${path}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== "") url.searchParams.set(key, String(value));
      }
    }
    return url.toString();
  }

  protected authHeaders(): Record<string, string> {
    return this.token ? { authorization: `Bearer ${this.token}` } : {};
  }

  protected ensurePaired(): void {
    if (this.unpaired) throw new ApiError(401, "unpaired");
  }

  protected trip(): void {
    if (this.unpaired) return;
    this.unpaired = true;
    try {
      this.onUnauthorized?.();
    } catch {
      // A broken listener must not hide the 401 that triggered it.
    }
  }

  protected async fail(response: Response): Promise<never> {
    let message = `error ${response.status}`;
    let details: { code?: string; retryAfterSeconds?: number; lockoutUntil?: number } = {};
    try {
      const body = (await response.json()) as {
        error?: unknown;
        code?: unknown;
        retryAfterSeconds?: unknown;
        lockoutUntil?: unknown;
      };
      if (typeof body?.error === "string") message = body.error;
      details = {
        ...(typeof body?.code === "string" ? { code: body.code } : {}),
        ...(typeof body?.retryAfterSeconds === "number"
          ? { retryAfterSeconds: body.retryAfterSeconds }
          : {}),
        ...(typeof body?.lockoutUntil === "number" ? { lockoutUntil: body.lockoutUntil } : {}),
      };
    } catch {
      // Body was not JSON; keep the status text.
    }
    if (response.status === 401) this.trip();
    throw new ApiError(response.status, apiErrorText(response.status, message, details.code), details);
  }

  protected async request(method: string, path: string, options: RequestOptions = {}): Promise<Response> {
    if (options.auth !== false) this.ensurePaired();
    const limit = options.timeoutMs ?? this.timeouts.call;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, limit);
    const signals: AbortSignal[] = [controller.signal];
    if (options.signal) signals.push(options.signal);
    const signal = signals.length > 1 && "any" in AbortSignal ? AbortSignal.any(signals) : controller.signal;
    try {
      const headers: Record<string, string> = {
        ...(options.auth === false ? {} : this.authHeaders()),
        ...(options.headers ?? {}),
      };
      let body: BodyInit | undefined;
      if (options.json !== undefined) {
        headers["content-type"] = "application/json";
        body = JSON.stringify(options.json);
      } else if (options.form !== undefined) {
        body = options.form;
      } else if (options.bytes) {
        body = options.bytes as unknown as BodyInit;
      }
      const response = await fetch(this.uri(path, options.query), {
        method,
        headers,
        body,
        signal,
      });
      return response;
    } catch (error) {
      if (timedOut) {
        throw new TimeoutError(
          translateNow("error.requestTimeout", { seconds: Math.round(limit / 1000) }),
        );
      }
      if (options.signal?.aborted) throw error;
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

}
