import { describe, it } from "node:test";
import { GOOGLE_SCOPES } from "./google.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { withDir } from "../testing/toolkit.js";
import { CLIENT_ID, CLIENT_SECRET, ACCESS, REFRESH, EMAIL, REDIRECT, AUTH_URL, newState, serviceFor, connect } from "./google.test-support.js";

describe("Google integration service", () => {
  it("builds a PKCE authorization URL and rejects invalid, reused, expired and denied callbacks", () =>
    withDir("kou-google-oauth-", async (dir) => {
      const state = newState();
      let clock = 100_000;
      const service = serviceFor(dir, state, { now: () => clock });
      const before = await service.status();
      assert.deepEqual(before, {
        available: true,
        connected: false,
        email: "",
        scopes: [],
        redirectUri: REDIRECT,
      });

      const auth = service.startAuth();
      const url = new URL(auth.url);
      assert.equal(`${url.origin}${url.pathname}`, AUTH_URL);
      assert.equal(url.searchParams.get("client_id"), CLIENT_ID);
      assert.equal(url.searchParams.get("redirect_uri"), REDIRECT);
      assert.equal(url.searchParams.get("response_type"), "code");
      assert.equal(url.searchParams.get("scope"), GOOGLE_SCOPES.join(" "));
      assert.equal(url.searchParams.get("access_type"), "offline");
      assert.equal(url.searchParams.get("prompt"), "consent");
      assert.equal(url.searchParams.get("code_challenge_method"), "S256");
      assert.equal(url.searchParams.get("state"), auth.state);
      assert.match(url.searchParams.get("code_challenge") ?? "", /^[A-Za-z0-9_-]{43}$/);
      const invalid = await service.handleCallback(
        new URLSearchParams({ code: "synthetic-code", state: "not-a-state" }),
      );
      assert.equal(invalid.status, 400);
      assert.match(invalid.html, /invalid or has already been used/);
      assert.equal(existsSync(join(dir, "integrations", "google.json")), false);

      const deniedState = service.startAuth().state;
      const denied = await service.handleCallback(
        new URLSearchParams({ error: "access_denied", state: deniedState }),
      );
      assert.equal(denied.status, 400);
      assert.match(denied.html, /cancelled or denied/);
      const reused = await service.handleCallback(
        new URLSearchParams({ code: "synthetic-code", state: deniedState }),
      );
      assert.equal(reused.status, 400);
      assert.equal(state.tokenParams.length, 0);

      const expiredState = service.startAuth().state;
      clock += 10 * 60_000 + 1;
      const expired = await service.handleCallback(
        new URLSearchParams({ code: "synthetic-code", state: expiredState }),
      );
      assert.equal(expired.status, 400);
      assert.match(expired.html, /expired/);
      assert.equal(state.tokenParams.length, 0);
      assert.equal(existsSync(join(dir, "integrations", "google.json")), false);
    }));

  it("exchanges the code with the saved PKCE verifier, writes tokens with mode 0600 and disconnects", () =>
    withDir("kou-google-callback-", async (dir) => {
      const state = newState();
      const service = serviceFor(dir, state);
      const { url } = service.startAuth();
      const authUrl = new URL(url);
      const callback = await service.handleCallback(
        new URLSearchParams({ code: "synthetic-code", state: authUrl.searchParams.get("state") ?? "" }),
      );
      assert.equal(callback.status, 200);
      assert.equal(callback.ok, true);
      assert.match(callback.html, new RegExp(EMAIL.replace(".", "\\.")));
      assert.ok(!callback.html.includes(ACCESS));
      assert.ok(!callback.html.includes(REFRESH));

      assert.equal(state.tokenParams.length, 1);
      const params = state.tokenParams[0]!;
      assert.equal(params.get("code"), "synthetic-code");
      assert.equal(params.get("client_id"), CLIENT_ID);
      assert.equal(params.get("client_secret"), CLIENT_SECRET);
      assert.equal(params.get("redirect_uri"), REDIRECT);
      assert.equal(params.get("grant_type"), "authorization_code");
      const challenge = authUrl.searchParams.get("code_challenge") ?? "";
      assert.equal(
        createHash("sha256").update(params.get("code_verifier") ?? "").digest("base64url"),
        challenge,
      );

      const tokenFile = join(dir, "integrations", "google.json");
      const stored = JSON.parse(await readFile(tokenFile, "utf-8")) as {
        accessToken: string;
        refreshToken?: string;
        expiresAt: number;
        email?: string;
        scopes: string[];
      };
      assert.equal(stored.accessToken, ACCESS);
      assert.equal(stored.refreshToken, REFRESH);
      assert.equal(stored.email, EMAIL);
      assert.ok(stored.scopes.includes("https://www.googleapis.com/auth/gmail.readonly"));
      if (process.platform !== "win32") {
        assert.equal((await stat(tokenFile)).mode & 0o777, 0o600);
      }

      const status = await service.status();
      assert.equal(status.connected, true);
      assert.equal(status.email, EMAIL);
      assert.ok(status.scopes.includes("https://www.googleapis.com/auth/calendar.events.readonly"));
      const statusText = JSON.stringify(status);
      assert.ok(!statusText.includes(ACCESS));
      assert.ok(!statusText.includes(REFRESH));

      const disconnected = await service.disconnect();
      assert.equal(disconnected.connected, false);
      assert.equal(disconnected.email, "");
      assert.equal(existsSync(tokenFile), false);
      assert.equal((await service.disconnect()).connected, false);
    }));

  it("refuses to start authorization without GOOGLE_CLIENT_ID and keeps the email optional", () =>
    withDir("kou-google-config-", async (dir) => {
      const unavailable = serviceFor(dir, newState(), { clientId: "" });
      assert.equal((await unavailable.status()).available, false);
      assert.throws(
        () => unavailable.startAuth(),
        /GOOGLE_CLIENT_ID/,
      );
      const state = newState();
      state.profileFails = true;
      const service = serviceFor(dir, state);
      await connect(service);
      const status = await service.status();
      assert.equal(status.connected, true);
      assert.equal(status.email, "");
    }));
});
