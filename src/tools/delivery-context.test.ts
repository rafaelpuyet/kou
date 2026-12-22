// An automated delivery carries its context to the agent without showing it to the person.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createBaseTools } from "./base.js";
import { Policy } from "./policy.js";
import { withRunScope } from "./run-scope.js";
import { runExecute, withDir } from "../testing/toolkit.js";
import { loadTranscript } from "../session/store.js";
import { defineRoutineJob } from "../routine/jobs.js";

describe("the context of an automated delivery", () => {
  it("is stored with the message for the agent and never sent to the user", () =>
    withDir("kou-delivery-context-", async (dataDir) => {
      const sent: string[] = [];
      const tools = createBaseTools({ dataDir, policy: new Policy({ dataDir }), ungated: true, sendRef: { used: false, silent: false } });
      const scope = {
        sessionId: "chat",
        routineName: "waha_watchdog",
        nonInteractive: true,
        sendRef: { fn: async (text: string) => { sent.push(text); return "delivered" as const; }, used: false, silent: false },
      };
      const result = await withRunScope(scope, () =>
        runExecute(tools.send_message, { kind: "message", text: "Revisé Waha.", context: "La sesión estaba caída; la reinicié y verifiqué." }));
      assert.deepEqual(result, { delivered: true });
      assert.deepEqual(sent, ["Revisé Waha."]);
      const transcript = await loadTranscript(dataDir, "kou");
      assert.equal(transcript.at(-1)?.role, "user");
      assert.match(transcript.at(-1)?.content ?? "", /^\[context\] La sesión estaba caída/);

      const quiet = await withRunScope({ ...scope, sendRef: { used: false, silent: false } }, () =>
        runExecute(tools.send_message, { kind: "message", bubbles: [{ text: "[SILENT]" }], context: "Servicio estable." }));
      assert.deepEqual(quiet, { delivered: false, silent: true });
      assert.equal((await loadTranscript(dataDir, "kou")).at(-1)?.content, "[context] Servicio estable.");
      assert.deepEqual(sent, ["Revisé Waha."]);
    }));

  it("keeps the context on a one-shot routine and rejects it elsewhere", () => {
    const job = defineRoutineJob({
      name: "dreaming-morning-11-12-2026",
      schedule: { kind: "once", runAt: "2026-12-11T07:00:00.000-03:00" },
      prompt: "",
      message: "Buen día.",
      context: "Aviso de dreaming del 11-12-2026.",
    });
    assert.deepEqual([job.message, job.context], ["Buen día.", "Aviso de dreaming del 11-12-2026."]);
    assert.throws(() => defineRoutineJob({ name: "x", schedule: { kind: "interval", ms: 60_000 }, prompt: "p", context: "no" }), /context requires/);
  });
});
