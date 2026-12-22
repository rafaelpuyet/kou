import { describe, it } from "node:test";
import { GoogleService } from "./google.js";
import assert from "node:assert/strict";
import { PushChannel } from "../gateway/push/channel.js";
import { withDir } from "../testing/toolkit.js";
import { ACCESS, EMAIL, REDIRECT, newState, serviceFor } from "./google.test-support.js";

describe("Google routes", () => {
  it("keeps the callback public and the status, auth and disconnect routes behind device auth", () =>
    withDir("kou-google-routes-", async (dir) => {
      const state = newState();
      const google = serviceFor(dir, state);
      const channel = new PushChannel({
        port: 0,
        host: "127.0.0.1",
        dataDir: dir,
        printPairing: false,
        google,
      });
      const base = `http://127.0.0.1:${await channel.listen()}`;
      try {
        assert.equal((await fetch(`${base}/integrations/google`)).status, 401);
        assert.equal(
          (await fetch(`${base}/integrations/google/auth`, { method: "POST" })).status,
          401,
        );
        assert.equal(
          (await fetch(`${base}/integrations/google/disconnect`, { method: "POST" })).status,
          401,
        );

        const pair = await fetch(`${base}/pair`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: channel.store.newPairCode(), name: "Test phone" }),
        });
        const { token } = (await pair.json()) as { token: string };
        const authHeaders = { authorization: `Bearer ${token}` };

        const initial = await fetch(`${base}/integrations/google`, { headers: authHeaders });
        assert.equal(initial.status, 200);
        assert.deepEqual(await initial.json(), {
          available: true,
          connected: false,
          email: "",
          scopes: [],
          redirectUri: REDIRECT,
        });

        const started = await fetch(`${base}/integrations/google/auth`, {
          method: "POST",
          headers: authHeaders,
        });
        assert.equal(started.status, 200);
        const { url: authUrl } = (await started.json()) as { url: string };
        const stateValue = new URL(authUrl).searchParams.get("state") ?? "";
        const callback = await fetch(
          `${base}/integrations/google/callback?code=synthetic-code&state=${encodeURIComponent(stateValue)}`,
        );
        assert.equal(callback.status, 200);
        assert.equal(callback.headers.get("content-type"), "text/html; charset=utf-8");
        assert.equal(callback.headers.get("cache-control"), "no-store");
        const callbackHtml = await callback.text();
        assert.match(callbackHtml, new RegExp(EMAIL.replace(".", "\\.")));
        assert.ok(!callbackHtml.includes(ACCESS));

        const badCallback = await fetch(
          `${base}/integrations/google/callback?error=access_denied&state=invalid`,
        );
        assert.equal(badCallback.status, 400);
        assert.equal(badCallback.headers.get("content-type"), "text/html; charset=utf-8");

        const connected = await fetch(`${base}/integrations/google`, { headers: authHeaders });
        const connectedBody = (await connected.json()) as {
          connected: boolean;
          email: string;
          scopes: string[];
        };
        assert.equal(connectedBody.connected, true);
        assert.equal(connectedBody.email, EMAIL);
        assert.ok(connectedBody.scopes.includes("openid"));

        const disconnected = await fetch(`${base}/integrations/google/disconnect`, {
          method: "POST",
          headers: authHeaders,
        });
        assert.equal(disconnected.status, 200);
        assert.equal(((await disconnected.json()) as { connected: boolean }).connected, false);
        assert.equal((await fetch(`${base}/integrations/google`, { headers: authHeaders })).status, 200);
      } finally {
        channel.stop();
      }
    }));

  it("reports auth as unavailable when GOOGLE_CLIENT_ID is missing", () =>
    withDir("kou-google-routes-unavailable-", async (dir) => {
      const channel = new PushChannel({
        port: 0,
        host: "127.0.0.1",
        dataDir: dir,
        printPairing: false,
        google: new GoogleService({ dataDir: dir }),
      });
      const base = `http://127.0.0.1:${await channel.listen()}`;
      try {
        const pair = await fetch(`${base}/pair`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: channel.store.newPairCode(), name: "Test phone" }),
        });
        const { token } = (await pair.json()) as { token: string };
        const authHeaders = { authorization: `Bearer ${token}` };
        const status = await fetch(`${base}/integrations/google`, { headers: authHeaders });
        assert.equal(((await status.json()) as { available: boolean }).available, false);
        const auth = await fetch(`${base}/integrations/google/auth`, {
          method: "POST",
          headers: authHeaders,
        });
        assert.equal(auth.status, 409);
        assert.match(String(((await auth.json()) as { error: string }).error), /GOOGLE_CLIENT_ID/);
      } finally {
        channel.stop();
      }
    }));
});
