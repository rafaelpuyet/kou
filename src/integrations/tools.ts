import { tool, zodSchema } from "ai";
import type { Tool } from "ai";
import { z } from "zod";
import type { ToolContext } from "../tools/context/context.js";
import { gated } from "../tools/context/context.js";
import { GoogleIntegrationError, type GoogleService } from "./google.js";

const GMAIL_BODY_LIMIT = 8000;
const CALENDAR_DESCRIPTION_LIMIT = 500;

interface GmailHeader {
  name?: unknown;
  value?: unknown;
}

interface GmailPart {
  mimeType?: unknown;
  body?: { data?: unknown };
  parts?: unknown;
  headers?: unknown;
}

interface GmailMessage {
  id?: unknown;
  snippet?: unknown;
  payload?: GmailPart;
}

interface GmailSummary {
  id: string;
  from?: string;
  subject?: string;
  date?: string;
  snippet?: string;
}

interface CalendarEventSummary {
  id: string;
  summary?: string;
  start?: string;
  end?: string;
  location?: string;
  description?: string;
  attendees?: number;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function clip(value: string, max: number): { text: string; truncated: boolean } {
  if (value.length <= max) return { text: value, truncated: false };
  return { text: `${value.slice(0, max - 1)}…`, truncated: true };
}

function headersOf(raw: unknown): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!Array.isArray(raw)) return headers;
  for (const item of raw) {
    const header = item as GmailHeader;
    const name = typeof header.name === "string" ? header.name.trim().toLowerCase() : "";
    const value = typeof header.value === "string" ? header.value.trim() : "";
    if (name !== "" && value !== "" && headers[name] === undefined) headers[name] = value;
  }
  return headers;
}

function decodeBase64Url(data: unknown): string {
  if (typeof data !== "string" || data === "") return "";
  try {
    return Buffer.from(data, "base64url").toString("utf8");
  } catch {
    return "";
  }
}

function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#39;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n\n")
    .trim();
}

function findMessageBody(part: unknown): { text: string; html: string } {
  const found = { text: "", html: "" };
  const walk = (value: unknown): void => {
    const current = asRecord(value) as GmailPart;
    if (Object.keys(current).length === 0) return;
    const mime = str(current.mimeType).toLowerCase();
    const decoded = decodeBase64Url(asRecord(current.body)["data"]);
    if (mime === "text/plain" && found.text === "") found.text = decoded;
    else if (mime === "text/html" && found.html === "") found.html = decoded;
    if (Array.isArray(current.parts)) for (const child of current.parts) walk(child);
  };
  walk(part);
  return found;
}

function googleHttpError(service: string, status: number): Error {
  if (status === 401) {
    return new Error(
      "The Google account is not authorized (401). Connect it again from Integrations.",
    );
  }
  if (status === 403) {
    return new Error(
      `Google denied access to ${service} (403). Check the account permissions.`,
    );
  }
  if (status === 429) {
    return new Error("Google rate limit reached (429). Try again later.");
  }
  if (status === 404) {
    return new Error(`${service} request was not found (404).`);
  }
  return new Error(`${service} request failed (${status}).`);
}

async function googleFetch(google: GoogleService, url: string, service: string): Promise<Response> {
  let response: Response;
  try {
    response = await google.apiFetch(url);
  } catch (err) {
    if (err instanceof GoogleIntegrationError) throw err;
    throw new Error("Could not reach Google. Try again later.");
  }
  if (!response.ok) throw googleHttpError(service, response.status);
  return response;
}

async function responseJson(response: Response, service: string): Promise<Record<string, unknown>> {
  try {
    const data = (await response.json()) as unknown;
    return asRecord(data);
  } catch {
    throw new Error(`${service} returned an unreadable response.`);
  }
}

function summaryFromMessage(id: string, message: GmailMessage): GmailSummary {
  const headers = headersOf(asRecord(message.payload)["headers"]);
  const summary: GmailSummary = { id };
  if (headers["from"] !== undefined) summary.from = headers["from"];
  if (headers["subject"] !== undefined) summary.subject = headers["subject"];
  if (headers["date"] !== undefined) summary.date = headers["date"];
  const snippet = str(message.snippet);
  if (snippet !== "") summary.snippet = snippet;
  return summary;
}

async function gmailSearch(
  google: GoogleService,
  query: string,
  maxResults: number,
): Promise<GmailSummary[]> {
  const searchUrl = new URL(`${google.gmailBaseUrl}/users/me/messages`);
  searchUrl.searchParams.set("q", query);
  searchUrl.searchParams.set("maxResults", String(maxResults));
  const listResponse = await googleFetch(google, searchUrl.toString(), "Gmail");
  const listed = await responseJson(listResponse, "Gmail");
  const ids = Array.isArray(listed["messages"])
    ? listed["messages"]
        .map((item) => str(asRecord(item)["id"]))
        .filter((id) => id !== "")
    : [];
  return Promise.all(
    ids.map(async (id) => {
      const messageUrl = new URL(
        `${google.gmailBaseUrl}/users/me/messages/${encodeURIComponent(id)}`,
      );
      messageUrl.searchParams.set("format", "metadata");
      messageUrl.searchParams.append("metadataHeaders", "From");
      messageUrl.searchParams.append("metadataHeaders", "Subject");
      messageUrl.searchParams.append("metadataHeaders", "Date");
      const response = await googleFetch(google, messageUrl.toString(), "Gmail");
      const message = (await responseJson(response, "Gmail")) as GmailMessage;
      return summaryFromMessage(id, message);
    }),
  );
}

async function gmailRead(google: GoogleService, id: string): Promise<Record<string, unknown>> {
  const messageUrl = new URL(`${google.gmailBaseUrl}/users/me/messages/${encodeURIComponent(id)}`);
  messageUrl.searchParams.set("format", "full");
  const response = await googleFetch(google, messageUrl.toString(), "Gmail");
  const message = (await responseJson(response, "Gmail")) as GmailMessage;
  const payload = asRecord(message.payload);
  const headers = headersOf(payload["headers"]);
  const found = findMessageBody(payload);
  let body = found.text.trim();
  if (body === "") {
    const html = found.html.trim() || decodeBase64Url(asRecord(payload["body"])["data"]).trim();
    body = html === "" ? "" : htmlToText(html);
  }
  const clipped = clip(body, GMAIL_BODY_LIMIT);
  return {
    id: str(message.id) || id,
    ...(headers["from"] !== undefined ? { from: headers["from"] } : {}),
    ...(headers["to"] !== undefined ? { to: headers["to"] } : {}),
    ...(headers["subject"] !== undefined ? { subject: headers["subject"] } : {}),
    ...(headers["date"] !== undefined ? { date: headers["date"] } : {}),
    body: clipped.text,
    ...(clipped.truncated ? { truncated: true } : {}),
  };
}

async function calendarEvents(
  google: GoogleService,
  input: { timeMin?: string; timeMax?: string; calendarId?: string; maxResults?: number },
): Promise<{ events: CalendarEventSummary[]; truncated?: true }> {
  const now = google.now();
  const parseTime = (raw: string | undefined, name: string): number | undefined => {
    const value = (raw ?? "").trim();
    if (value === "") return undefined;
    // A bare date is a local day; Date.parse alone reads it as midnight UTC.
    const parsed = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00` : value);
    if (!Number.isFinite(parsed)) {
      throw new Error(`calendar ${name} must be a valid ISO 8601 date`);
    }
    return parsed;
  };
  const minProvided = parseTime(input.timeMin, "timeMin");
  const maxProvided = parseTime(input.timeMax, "timeMax");
  const timeMinMs = minProvided ?? now;
  const timeMaxMs = maxProvided ?? timeMinMs + 7 * 24 * 60 * 60 * 1000;
  if (timeMaxMs <= timeMinMs) {
    throw new Error("calendar timeMax must be after timeMin");
  }
  const calendarId = (input.calendarId ?? "").trim() || "primary";
  const requested = input.maxResults ?? 20;
  if (!Number.isInteger(requested) || requested < 1 || requested > 50) {
    throw new Error("calendar maxResults must be an integer between 1 and 50");
  }
  const url = new URL(
    `${google.calendarBaseUrl}/calendars/${encodeURIComponent(calendarId)}/events`,
  );
  url.searchParams.set("timeMin", new Date(timeMinMs).toISOString());
  url.searchParams.set("timeMax", new Date(timeMaxMs).toISOString());
  url.searchParams.set("singleEvents", "true");
  url.searchParams.set("orderBy", "startTime");
  url.searchParams.set("maxResults", String(requested));
  const response = await googleFetch(google, url.toString(), "Google Calendar");
  const data = await responseJson(response, "Google Calendar");
  const items = Array.isArray(data["items"]) ? data["items"] : [];
  const events: CalendarEventSummary[] = [];
  for (const raw of items) {
    const item = asRecord(raw);
    const id = str(item["id"]);
    if (id === "") continue;
    const event: CalendarEventSummary = { id };
    const summary = str(item["summary"]);
    if (summary !== "") event.summary = summary;
    const start = asRecord(item["start"]);
    const startValue = str(start["dateTime"]) || str(start["date"]);
    if (startValue !== "") event.start = startValue;
    const end = asRecord(item["end"]);
    const endValue = str(end["dateTime"]) || str(end["date"]);
    if (endValue !== "") event.end = endValue;
    const location = str(item["location"]);
    if (location !== "") event.location = location;
    const description = str(item["description"]);
    if (description !== "") event.description = clip(description, CALENDAR_DESCRIPTION_LIMIT).text;
    if (Array.isArray(item["attendees"])) event.attendees = item["attendees"].length;
    events.push(event);
  }
  return { events, ...(str(data["nextPageToken"]) !== "" ? { truncated: true as const } : {}) };
}

export function createGoogleTools(ctx: ToolContext, google: GoogleService): Record<string, Tool> {
  const gmail = tool({
    description:
      "Read-only Gmail access for the connected Google account. `search` finds messages by Gmail " +
      "query and returns headers and snippets; `read` returns one message's headers and plain-text " +
      "body (or text extracted from HTML), truncated to 8000 characters. It never sends, deletes or changes mail.",
    inputSchema: zodSchema(
      z.object({
        action: z.enum(["search", "read"]).describe("search: find messages. read: open one message."),
        query: z.string().optional().describe("search: Gmail search query. `q` is an alias."),
        q: z.string().optional().describe("search: alias of query."),
        maxResults: z.number().int().min(1).max(20).optional().describe("search: 1..20, default 10."),
        id: z.string().optional().describe("read: message id."),
      }),
    ),
    execute: (input: {
      action: "search" | "read";
      query?: string;
      q?: string;
      maxResults?: number;
      id?: string;
    }) =>
      gated("gmail", ctx, input, async () => {
        if (input.action === "search") {
          const query = (input.query ?? input.q ?? "").trim();
          if (query === "") throw new Error("gmail search requires a non-empty query");
          const maxResults = input.maxResults ?? 10;
          if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 20) {
            throw new Error("gmail maxResults must be an integer between 1 and 20");
          }
          return gmailSearch(google, query, maxResults);
        }
        if (input.action === "read") {
          const id = (input.id ?? "").trim();
          if (id === "") throw new Error("gmail read requires a message id");
          return gmailRead(google, id);
        }
        throw new Error(`unknown action: ${String(input.action)}`);
      }),
  });

  const calendar = tool({
    description:
      "Read-only Google Calendar access for the connected Google account. `events` lists events in " +
      "a time range (default now to seven days ahead) with summary, start, end, location, a truncated " +
      "description and attendee count; `truncated` means more events exist in the range. It never creates, edits or deletes events.",
    inputSchema: zodSchema(
      z.object({
        action: z.enum(["events"]).optional().describe("events: list calendar events (default)."),
        timeMin: z.string().optional().describe("events: ISO 8601 start. A bare date is local midnight. Default now."),
        timeMax: z.string().optional().describe("events: ISO 8601 end, exclusive. Default seven days after start."),
        calendarId: z.string().optional().describe("events: calendar id. Default primary."),
        maxResults: z.number().int().min(1).max(50).optional().describe("events: 1..50, default 20."),
      }),
    ),
    execute: (input: {
      action?: "events";
      timeMin?: string;
      timeMax?: string;
      calendarId?: string;
      maxResults?: number;
    }) =>
      gated("calendar", ctx, input, async () => {
        const action = input.action ?? "events";
        if (action !== "events") throw new Error(`unknown action: ${String(action)}`);
        return calendarEvents(google, input);
      }),
  });

  return { gmail, calendar };
}
