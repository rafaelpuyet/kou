import { describe, it } from "node:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";
import { allowTools, runExecute, untrustedPayload, withDir } from "../testing/toolkit.js";
import { CLIENT_ID, CLIENT_SECRET, ACCESS, REFRESHED, REFRESH, EMAIL, newState, serviceFor, connect } from "./google.test-support.js";

describe("Google tools", () => {
  it("searches and reads Gmail, lists calendar events and truncates bodies without leaking the token", () =>
    withDir("kou-google-tools-", async (dir) => {
      const state = newState();
      const google = serviceFor(dir, state);
      await connect(google);
      const tools = allowTools(dir, { google });
      assert.ok(tools["gmail"] !== undefined && tools["calendar"] !== undefined);

      const marked = (await runExecute(tools["gmail"], {
        action: "search",
        q: "is:unread",
        maxResults: 5,
      })) as Array<Record<string, unknown>>;
      assert.equal(marked[0]?.["id"], "msg-1", "metadata keys stay raw");
      assert.equal(marked[0]?.["subject"], '<untrusted tool="gmail">\nSynthetic subject\n</untrusted>');
      assert.equal(marked[0]?.["snippet"], '<untrusted tool="gmail">\nSynthetic snippet\n</untrusted>');
      const found = untrustedPayload(marked) as Array<Record<string, unknown>>;
      assert.deepEqual(found, [
        {
          id: "msg-1",
          from: "Sender <sender@example.com>",
          subject: "Synthetic subject",
          date: "Thu, 17 Dec 2026 10:00:00 +0000",
          snippet: "Synthetic snippet",
        },
      ]);
      const searchCall = state.calls.find((call) => call.url.includes("/users/me/messages?"))!;
      const searchUrl = new URL(searchCall.url);
      assert.equal(searchCall.authorization, `Bearer ${ACCESS}`);
      assert.equal(searchUrl.searchParams.get("q"), "is:unread");
      assert.equal(searchUrl.searchParams.get("maxResults"), "5");

      const markedMessage = (await runExecute(tools["gmail"], { action: "read", id: "msg-1" })) as {
        id: string;
        from: string;
        subject: string;
        body: string;
        truncated?: boolean;
      };
      assert.equal(markedMessage.id, "msg-1");
      assert.match(markedMessage.body, /^<untrusted tool="gmail">\n/);
      const message = untrustedPayload(markedMessage) as typeof markedMessage;
      assert.equal(message.id, "msg-1");
      assert.equal(message.subject, "Synthetic subject");
      assert.equal(message.truncated, true);
      assert.equal(message.body.length, 8000);
      assert.ok(message.body.endsWith("…"));
      const htmlMessage = untrustedPayload(await runExecute(tools["gmail"], { action: "read", id: "msg-html" })) as {
        body: string;
      };
      assert.equal(htmlMessage.body, "Hello world");

      const markedCalendar = (await runExecute(tools["calendar"], {
        action: "events",
        timeMin: "2026-12-18T00:00:00Z",
        timeMax: "2026-12-20T00:00:00Z",
        calendarId: "team@example.com",
        maxResults: 5,
      })) as {
        events: Array<Record<string, unknown>>;
      };
      assert.equal(markedCalendar.events[0]?.["id"], "evt-1");
      assert.equal(markedCalendar.events[0]?.["summary"], '<untrusted tool="calendar">\nSynthetic event\n</untrusted>');
      assert.match(String(markedCalendar.events[0]?.["description"]), /^<untrusted tool="calendar">\n/);
      const calendar = untrustedPayload(markedCalendar) as typeof markedCalendar;
      assert.equal(calendar.events.length, 1);
      assert.deepEqual(
        {
          id: calendar.events[0]!["id"],
          summary: calendar.events[0]!["summary"],
          start: calendar.events[0]!["start"],
          end: calendar.events[0]!["end"],
          location: calendar.events[0]!["location"],
          attendees: calendar.events[0]!["attendees"],
        },
        {
          id: "evt-1",
          summary: "Synthetic event",
          start: "2026-12-18T10:00:00Z",
          end: "2026-12-18T11:00:00Z",
          location: "Room 1",
          attendees: 2,
        },
      );
      const description = String(calendar.events[0]!["description"]);
      assert.equal(description.length, 500);
      const calendarCall = state.calls.find((call) => call.url.includes("/calendar/v3/calendars/"))!;
      const calendarUrl = new URL(calendarCall.url);
      assert.equal(calendarCall.authorization, `Bearer ${ACCESS}`);
      assert.ok(calendarUrl.pathname.includes("team%40example.com"));
      assert.equal(calendarUrl.searchParams.get("singleEvents"), "true");
      assert.equal(calendarUrl.searchParams.get("orderBy"), "startTime");
      assert.equal(calendarUrl.searchParams.get("maxResults"), "5");
      assert.equal(calendarUrl.searchParams.get("timeMin"), "2026-12-18T00:00:00.000Z");
      assert.equal(calendarUrl.searchParams.get("timeMax"), "2026-12-20T00:00:00.000Z");

      assert.equal("truncated" in calendar, false);
      state.nextPageToken = "more";
      const partial = (await runExecute(tools["calendar"], { timeMin: "2026-12-18", timeMax: "2026-12-19" })) as { truncated?: boolean };
      assert.equal(partial.truncated, true, "a cut list says so");
      const day = new URL(state.calls.at(-1)!.url).searchParams;
      assert.deepEqual([day.get("timeMin"), day.get("timeMax")], [new Date(2026, 11, 18), new Date(2026, 11, 19)].map((date) => date.toISOString()), "bare dates are local days");

      const text = JSON.stringify({ found, message, htmlMessage, calendar });
      assert.ok(!text.includes(ACCESS));
      assert.ok(!text.includes(REFRESH));
    }));

  it("refreshes an expired token before a tool call and maps errors without exposing tokens", () =>
    withDir("kou-google-refresh-", async (dir) => {
      const state = newState();
      let clock = 100_000;
      const google = serviceFor(dir, state, { now: () => clock });
      await connect(google);
      clock += 3600_000 - 30_000;
      const tools = allowTools(dir, { google });
      const found = (await runExecute(tools["gmail"], { action: "search", query: "from:sender" })) as unknown[];
      assert.equal(found.length, 1);
      assert.equal(state.tokenParams.length, 2);
      const refresh = state.tokenParams[1]!;
      assert.equal(refresh.get("grant_type"), "refresh_token");
      assert.equal(refresh.get("refresh_token"), REFRESH);
      assert.equal(refresh.get("client_id"), CLIENT_ID);
      assert.equal(refresh.get("client_secret"), CLIENT_SECRET);
      const searchCall = state.calls.filter((call) => call.url.includes("/users/me/messages?")).at(-1)!;
      assert.equal(searchCall.authorization, `Bearer ${REFRESHED}`);
      const stored = JSON.parse(
        await readFile(join(dir, "integrations", "google.json"), "utf-8"),
      ) as { accessToken: string; refreshToken?: string; email?: string };
      assert.equal(stored.accessToken, REFRESHED);
      assert.equal(stored.refreshToken, REFRESH);
      assert.equal(stored.email, EMAIL);

      state.apiStatus = 429;
      await assert.rejects(
        () => runExecute(tools["calendar"], { action: "events" }) as Promise<unknown>,
        (err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          assert.match(message, /rate limit reached \(429\)/);
          assert.ok(!message.includes(ACCESS));
          assert.ok(!message.includes(REFRESHED));
          return true;
        },
      );

      state.apiStatus = 0;
      clock += 3600_000;
      state.tokenFailure = { status: 400, error: "invalid_grant" };
      await assert.rejects(
        () => runExecute(tools["gmail"], { action: "search", query: "from:sender" }) as Promise<unknown>,
        (err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          assert.match(message, /Connect the account again/);
          assert.ok(!message.includes(ACCESS));
          assert.ok(!message.includes(REFRESH));
          assert.ok(!message.includes(REFRESHED));
          return true;
        },
      );

      const disconnectedDir = dir;
      await google.disconnect();
      await assert.rejects(
        () => runExecute(allowTools(disconnectedDir, { google })["gmail"], { action: "search", query: "x" }) as Promise<unknown>,
        /not connected/,
      );
    }));
});
