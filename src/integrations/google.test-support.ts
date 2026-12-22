import assert from "node:assert/strict";
import { GOOGLE_SCOPES, GoogleService } from "./google.js";

export const CLIENT_ID = "synthetic-client-id.apps.example.com";
export const CLIENT_SECRET = "synthetic-client-secret";
export const ACCESS = "synthetic-access-token-111";
export const REFRESHED = "synthetic-access-token-222";
export const REFRESH = "synthetic-refresh-token-333";
export const EMAIL = "person@example.com";
export const REDIRECT = "http://127.0.0.1:8788/integrations/google/callback";
export const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GMAIL_BASE = "https://gmail.googleapis.com/gmail/v1";
export const CALENDAR_BASE = "https://www.googleapis.com/calendar/v3";

export interface RecordedCall {
  url: string;
  method: string;
  authorization: string;
  body: string;
}

export interface FakeState {
  calls: RecordedCall[];
  tokenParams: URLSearchParams[];
  tokenFailure: { status: number; error: string } | null;
  apiStatus: number;
  profileFails: boolean;
  nextPageToken?: string;
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function headersOfCall(init: RequestInit | undefined): Headers {
  return new Headers(init?.headers);
}

export function fakeGoogleFetch(state: FakeState): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const body = typeof init?.body === "string" ? init.body : "";
    state.calls.push({
      url,
      method: init?.method ?? "GET",
      authorization: headersOfCall(init).get("authorization") ?? "",
      body,
    });
    if (url === TOKEN_URL) {
      const params = new URLSearchParams(body);
      state.tokenParams.push(params);
      if (state.tokenFailure !== null) {
        return jsonResponse({ error: state.tokenFailure.error }, state.tokenFailure.status);
      }
      if (params.get("grant_type") === "authorization_code") {
        return jsonResponse({
          access_token: ACCESS,
          refresh_token: REFRESH,
          expires_in: 3600,
          scope: GOOGLE_SCOPES.join(" "),
          token_type: "Bearer",
        });
      }
      return jsonResponse({
        access_token: REFRESHED,
        expires_in: 3600,
        token_type: "Bearer",
      });
    }
    if (parsed.pathname === "/gmail/v1/users/me/profile") {
      if (state.profileFails) return jsonResponse({ error: "unavailable" }, 503);
      return jsonResponse({ emailAddress: EMAIL });
    }
    if (state.apiStatus !== 0) {
      return jsonResponse({ error: "failure" }, state.apiStatus);
    }
    if (parsed.pathname === "/gmail/v1/users/me/messages") {
      return jsonResponse({ messages: [{ id: "msg-1" }] });
    }
    if (parsed.pathname.startsWith("/gmail/v1/users/me/messages/")) {
      const id = decodeURIComponent(parsed.pathname.slice("/gmail/v1/users/me/messages/".length));
      const headers = [
        { name: "From", value: "Sender <sender@example.com>" },
        { name: "To", value: EMAIL },
        { name: "Subject", value: "Synthetic subject" },
        { name: "Date", value: "Thu, 17 Dec 2026 10:00:00 +0000" },
      ];
      if (parsed.searchParams.get("format") === "metadata") {
        return jsonResponse({ id, snippet: "Synthetic snippet", payload: { headers } });
      }
      if (id === "msg-html") {
        return jsonResponse({
          id,
          payload: {
            headers,
            parts: [
              {
                mimeType: "text/html",
                body: { data: Buffer.from("<p>Hello <b>world</b></p>", "utf8").toString("base64url") },
              },
            ],
          },
        });
      }
      return jsonResponse({
        id,
        payload: {
          headers,
          parts: [
            {
              mimeType: "text/plain",
              body: { data: Buffer.from("M".repeat(9000), "utf8").toString("base64url") },
            },
          ],
        },
      });
    }
    if (parsed.pathname.startsWith("/calendar/v3/calendars/") && parsed.pathname.endsWith("/events")) {
      return jsonResponse({
        nextPageToken: state.nextPageToken,
        items: [
          {
            id: "evt-1",
            summary: "Synthetic event",
            start: { dateTime: "2026-12-18T10:00:00Z" },
            end: { dateTime: "2026-12-18T11:00:00Z" },
            location: "Room 1",
            description: "D".repeat(600),
            attendees: [{ email: "one@example.com" }, { email: "two@example.com" }],
          },
        ],
      });
    }
    return jsonResponse({ error: "not found" }, 404);
  }) as unknown as typeof fetch;
}

export function newState(): FakeState {
  return {
    calls: [],
    tokenParams: [],
    tokenFailure: null,
    apiStatus: 0,
    profileFails: false,
  };
}

export function serviceFor(
  dir: string,
  state: FakeState,
  options: { clientId?: string; clientSecret?: string; now?: () => number } = {},
): GoogleService {
  return new GoogleService({
    dataDir: dir,
    clientId: options.clientId ?? CLIENT_ID,
    clientSecret: options.clientSecret ?? CLIENT_SECRET,
    redirectUri: REDIRECT,
    authUrl: AUTH_URL,
    tokenUrl: TOKEN_URL,
    gmailBaseUrl: GMAIL_BASE,
    calendarBaseUrl: CALENDAR_BASE,
    fetchFn: fakeGoogleFetch(state),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
}

export async function connect(service: GoogleService): Promise<string> {
  const { url } = service.startAuth();
  const state = new URL(url).searchParams.get("state") ?? "";
  const result = await service.handleCallback(new URLSearchParams({ code: "synthetic-code", state }));
  assert.equal(result.status, 200);
  return url;
}
