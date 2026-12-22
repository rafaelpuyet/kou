import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../atomic.js";
import { errorHtml, successHtml } from "./google-html.js";

export const GOOGLE_SCOPES = [
  "openid",
  "email",
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/calendar.events.readonly",
] as const;

const DEFAULT_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const DEFAULT_TOKEN_URL = "https://oauth2.googleapis.com/token";
const DEFAULT_GMAIL_BASE_URL = "https://gmail.googleapis.com/gmail/v1";
const DEFAULT_CALENDAR_BASE_URL = "https://www.googleapis.com/calendar/v3";
const DEFAULT_REDIRECT_URI = "http://127.0.0.1:8788/integrations/google/callback";
const STATE_TTL_MS = 10 * 60_000;
const REFRESH_MARGIN_MS = 60_000;
const TOKEN_FILE_MODE = 0o600;

export interface GoogleIntegrationStatus {
  available: boolean;
  connected: boolean;
  email: string;
  scopes: string[];
  redirectUri: string;
}

export interface GoogleTokenRecord {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  email?: string;
  scopes: string[];
}

export interface GoogleCallbackResult {
  ok: boolean;
  status: number;
  html: string;
}

export interface GoogleServiceOptions {
  dataDir: string;
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  fetchFn?: typeof fetch;
  now?: () => number;
  authUrl?: string;
  tokenUrl?: string;
  gmailBaseUrl?: string;
  calendarBaseUrl?: string;
}

export class GoogleIntegrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GoogleIntegrationError";
  }
}

interface PendingAuth {
  codeVerifier: string;
  redirectUri: string;
  expiresAt: number;
}

function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value.trim() : "";
}

function numberField(record: Record<string, unknown>, key: string, fallback: number): number {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const data = (await response.json()) as unknown;
    return typeof data === "object" && data !== null && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function tokenErrorMessage(data: Record<string, unknown>, fallback: string): string {
  const error = stringField(data, "error");
  if (error === "invalid_grant") {
    return "Google authorization expired or was revoked. Connect the account again from Integrations.";
  }
  if (error === "access_denied") return "Google authorization was cancelled or denied.";
  if (error === "invalid_client") {
    return "Google rejected the server's client credentials. Check GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.";
  }
  return fallback;
}

function parseTokenRecord(raw: unknown): GoogleTokenRecord | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const accessToken = stringField(record, "accessToken");
  const expiresAt = numberField(record, "expiresAt", Number.NaN);
  if (accessToken === "" || !Number.isFinite(expiresAt)) return null;
  const refreshToken = stringField(record, "refreshToken");
  const email = stringField(record, "email");
  const scopes = Array.isArray(record["scopes"])
    ? record["scopes"].filter((item): item is string => typeof item === "string")
    : [];
  return {
    accessToken,
    ...(refreshToken !== "" ? { refreshToken } : {}),
    expiresAt,
    ...(email !== "" ? { email } : {}),
    scopes,
  };
}

export class GoogleService {
  readonly redirectUri: string;
  readonly gmailBaseUrl: string;
  readonly calendarBaseUrl: string;
  private readonly dataDir: string;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly fetchFn: typeof fetch;
  private readonly clock: () => number;
  private readonly authUrl: string;
  private readonly tokenUrl: string;
  private readonly pending = new Map<string, PendingAuth>();

  constructor(options: GoogleServiceOptions) {
    this.dataDir = options.dataDir;
    this.clientId = (options.clientId ?? "").trim();
    this.clientSecret = (options.clientSecret ?? "").trim();
    const redirect = (options.redirectUri ?? "").trim();
    this.redirectUri = redirect === "" ? DEFAULT_REDIRECT_URI : redirect;
    this.fetchFn = options.fetchFn ?? fetch;
    this.clock = options.now ?? Date.now;
    this.authUrl = options.authUrl ?? DEFAULT_AUTH_URL;
    this.tokenUrl = options.tokenUrl ?? DEFAULT_TOKEN_URL;
    this.gmailBaseUrl = (options.gmailBaseUrl ?? DEFAULT_GMAIL_BASE_URL).replace(/\/+$/, "");
    this.calendarBaseUrl = (options.calendarBaseUrl ?? DEFAULT_CALENDAR_BASE_URL).replace(/\/+$/, "");
  }

  get available(): boolean {
    return this.clientId !== "";
  }

  now(): number {
    return this.clock();
  }

  private get tokenFile(): string {
    return join(this.dataDir, "integrations", "google.json");
  }

  async status(): Promise<GoogleIntegrationStatus> {
    const token = await this.loadToken();
    return {
      available: this.available,
      connected: token !== null,
      email: token?.email ?? "",
      scopes: token?.scopes ?? [],
      redirectUri: this.redirectUri,
    };
  }

  startAuth(): { url: string; state: string } {
    if (!this.available) {
      throw new GoogleIntegrationError(
        "Google integration is not configured. Set GOOGLE_CLIENT_ID on the server.",
      );
    }
    const now = this.now();
    for (const [key, pending] of this.pending) {
      if (pending.expiresAt <= now) this.pending.delete(key);
    }
    const state = randomBytes(24).toString("base64url");
    const codeVerifier = randomBytes(32).toString("base64url");
    const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
    const redirectUri = this.redirectUri;
    this.pending.set(state, { codeVerifier, redirectUri, expiresAt: now + STATE_TTL_MS });
    const url = new URL(this.authUrl);
    url.searchParams.set("client_id", this.clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", GOOGLE_SCOPES.join(" "));
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "consent");
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
    return { url: url.toString(), state };
  }

  async handleCallback(query: URLSearchParams): Promise<GoogleCallbackResult> {
    const state = (query.get("state") ?? "").trim();
    const pending = state === "" ? undefined : this.pending.get(state);
    if (state !== "") this.pending.delete(state);
    if (pending === undefined) {
      return this.callbackError("The authorization request is invalid or has already been used.");
    }
    if (pending.expiresAt <= this.now()) {
      return this.callbackError("The authorization request has expired. Start again from Integrations.");
    }
    const providerError = (query.get("error") ?? "").trim();
    if (providerError !== "") {
      return this.callbackError(
        providerError === "access_denied"
          ? "Google authorization was cancelled or denied."
          : "Google authorization was not completed.",
      );
    }
    const code = (query.get("code") ?? "").trim();
    if (code === "") {
      return this.callbackError("The authorization response did not include a code.");
    }
    try {
      const token = await this.exchangeCode(code, pending);
      const email = await this.fetchEmail(token.accessToken);
      const record: GoogleTokenRecord = { ...token, ...(email !== "" ? { email } : {}) };
      await this.saveToken(record);
      return { ok: true, status: 200, html: successHtml(email) };
    } catch (err) {
      return this.callbackError(
        err instanceof GoogleIntegrationError
          ? err.message
          : "Google authorization could not be completed. Try again.",
      );
    }
  }

  async disconnect(): Promise<GoogleIntegrationStatus> {
    this.pending.clear();
    await rm(this.tokenFile, { force: true });
    return this.status();
  }

  async accessToken(): Promise<string> {
    const token = await this.loadToken();
    if (token === null) {
      throw new GoogleIntegrationError("Google account is not connected. Connect it from Integrations.");
    }
    if (token.expiresAt - this.now() > REFRESH_MARGIN_MS) return token.accessToken;
    if (token.refreshToken === undefined || token.refreshToken === "") {
      throw new GoogleIntegrationError(
        "Google authorization expired. Connect the account again from Integrations.",
      );
    }
    return this.refreshAccessToken(token);
  }

  async apiFetch(url: string, init: RequestInit = {}): Promise<Response> {
    const token = await this.accessToken();
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    headers.set("accept", "application/json");
    return this.fetchFn(url, { ...init, headers });
  }

  private callbackError(message: string): GoogleCallbackResult {
    return { ok: false, status: 400, html: errorHtml(message) };
  }

  private async loadToken(): Promise<GoogleTokenRecord | null> {
    try {
      const raw = await readFile(this.tokenFile, "utf-8");
      return parseTokenRecord(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  private async saveToken(token: GoogleTokenRecord): Promise<void> {
    await mkdir(dirname(this.tokenFile), { recursive: true });
    await writeFileAtomic(this.tokenFile, JSON.stringify(token, null, 2), TOKEN_FILE_MODE);
  }

  private async tokenRequest(body: URLSearchParams, fallbackMessage: string): Promise<GoogleTokenRecord> {
    let response: Response;
    try {
      response = await this.fetchFn(this.tokenUrl, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: body.toString(),
      });
    } catch {
      throw new GoogleIntegrationError("Google authorization could not reach Google. Try again.");
    }
    const record = await readJson(response);
    if (!response.ok) {
      throw new GoogleIntegrationError(tokenErrorMessage(record, fallbackMessage));
    }
    const accessToken = stringField(record, "access_token");
    if (accessToken === "") {
      throw new GoogleIntegrationError("Google did not return an access token.");
    }
    const refreshToken = stringField(record, "refresh_token");
    const expiresIn = numberField(record, "expires_in", 3600);
    const scope = stringField(record, "scope");
    return {
      accessToken,
      ...(refreshToken !== "" ? { refreshToken } : {}),
      expiresAt: this.now() + Math.max(0, expiresIn) * 1000,
      scopes: scope === "" ? [] : scope.split(/\s+/).filter(Boolean),
    };
  }

  private async exchangeCode(
    code: string,
    pending: PendingAuth,
  ): Promise<Omit<GoogleTokenRecord, "email">> {
    const body = new URLSearchParams({
      code,
      client_id: this.clientId,
      redirect_uri: pending.redirectUri,
      grant_type: "authorization_code",
      code_verifier: pending.codeVerifier,
    });
    if (this.clientSecret !== "") body.set("client_secret", this.clientSecret);
    const token = await this.tokenRequest(body, "Google authorization failed. Try again.");
    return {
      ...token,
      scopes: token.scopes.length > 0 ? token.scopes : [...GOOGLE_SCOPES],
    };
  }

  private async refreshAccessToken(token: GoogleTokenRecord): Promise<string> {
    const body = new URLSearchParams({
      client_id: this.clientId,
      refresh_token: token.refreshToken ?? "",
      grant_type: "refresh_token",
    });
    if (this.clientSecret !== "") body.set("client_secret", this.clientSecret);
    const refreshed = await this.tokenRequest(
      body,
      "Google authorization expired or was revoked. Connect the account again from Integrations.",
    );
    const updated: GoogleTokenRecord = {
      ...token,
      accessToken: refreshed.accessToken,
      expiresAt: refreshed.expiresAt,
      scopes: refreshed.scopes.length > 0 ? refreshed.scopes : token.scopes,
      ...(refreshed.refreshToken !== undefined ? { refreshToken: refreshed.refreshToken } : {}),
    };
    await this.saveToken(updated);
    return updated.accessToken;
  }

  private async fetchEmail(accessToken: string): Promise<string> {
    try {
      const response = await this.fetchFn(`${this.gmailBaseUrl}/users/me/profile`, {
        headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
      });
      if (!response.ok) return "";
      return stringField(await readJson(response), "emailAddress");
    } catch {
      return "";
    }
  }
}
