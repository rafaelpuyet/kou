import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { withFallback } from "../../llm/fallback.js";
import { beginRoutineSession, latestRoutineSession } from "../../routine/sessions.js";
import { withDir } from "../../testing/tmp.js";
import { routineRecord, routineSetupDeps } from "../../testing/toolkit.js";
import { defaultDreamingRecord } from "../../routine/defaults.js";
import { loadRoutineJobs, saveRoutineJobs, setRoutineProfile } from "../../routine/store.js";
import type { RoutineJobRecord } from "../../routine/store.js";
import { createSession, defaultSessionId, setSessionProfile } from "../../session/index.js";
import { routineAgenda } from "../routine/routine-model.js";
import { setupRoutine } from "../routine/routine.js";
import { ProfileHealth } from "./profile-health.js";

const offline = async (): Promise<never> => { throw new Error("503 provider unavailable"); };

describe("Model profile health", () => {
  it("deduplicates concurrent failures per profile, probes only idle outages and restores on fallback", () =>
    withDir("profile-health-", async dir => {
      let now = 0;
      const alerts: string[] = [];
      const restored: string[] = [];
      const probes: string[] = [];
      const open = () => {
        const health = new ProfileHealth(dir, async id => {
          probes.push(id);
          return id === "a";
        }, () => now);
        health.notify = async id => { alerts.push(id); return true; };
        health.recovered = id => restored.push(id);
        return health;
      };
      let health = open();
      await Promise.all(["a", "a", "b"].map(id => assert.rejects(health.run(id, offline))));
      assert.deepEqual(alerts, ["a", "b"]);
      now = 3_599_999;
      health = open();
      await health.tick();
      assert.deepEqual(probes, []);
      now++;
      await Promise.all([health.tick(), health.tick()]);
      assert.deepEqual(probes.sort(), ["a", "b"]);
      assert.deepEqual(restored, ["a"]);
      await health.run("b", () => withFallback({
        primary: "primary", fallback: "backup", sameModelRetries: 0,
        run: async model => model === "primary" ? offline() : "answer",
      }));
      assert.deepEqual(restored, ["a", "b"]);
      now += 3_600_000;
      await health.tick();
      assert.equal(probes.length, 2);
      await assert.rejects(health.run("b", offline));
      assert.deepEqual(alerts, ["a", "b", "b"]);
    }));

  it("keeps a newer failure when a slow probe returns success", () =>
    withDir("profile-race-", async dir => {
      let now = 0;
      const health: ProfileHealth = new ProfileHealth(dir, async id => {
        await assert.rejects(health.run(id, offline));
        return true;
      }, () => now);
      await assert.rejects(health.run("a", offline));
      now += 3_600_000;
      await health.tick();
      assert.equal(health.isDown("a"), true);
    }));

  it("resumes the same routine after restart and exhausts exactly two delayed retries", () =>
    withDir("profile-retry-", async dir => {
      let now = 0;
      const session = beginRoutineSession(dir, "digest");
      const attempts: number[] = [];
      const execute = async () => { attempts.push(now); return offline(); };
      const first = new ProfileHealth(dir, async () => false, () => now, async () => { throw new Error("shutdown"); });
      await assert.rejects(first.routine(() => "a", session, "work", execute), /shutdown/);
      now += 100_000;
      const next = new ProfileHealth(dir, async () => false, () => now, async ms => { now += ms; });
      const saved = latestRoutineSession(dir, "digest", true)!;
      assert.equal(saved.id, session.id);
      await assert.rejects(next.routine(() => "a", saved, "work", execute), /503/);
      assert.deepEqual(attempts, [0, 300_000, 600_000]);
      assert.equal(latestRoutineSession(dir, "digest")?.phase, "complete");
      assert.equal(latestRoutineSession(dir, "digest", true), undefined);
    }));

  it("runs each provider before each five-minute wait and retires an exhausted one-shot", () =>
    withDir("profile-once-", async dir => {
      let now = 0;
      const calls: string[] = [];
      const health = new ProfileHealth(dir, async () => false, () => now, async ms => { now += ms; });
      const told: unknown[] = [];
      health.routineError = (_session, job, attempt, profile, reason) => { told.push([job, attempt, profile, reason]); };
      const job = routineRecord({ name: "once-model", prompt: "Report", schedule: { kind: "once", runAt: "2099-01-01T12:00:00Z" } });
      await saveRoutineJobs(dir, [job]);
      const registry = await setupRoutine(routineSetupDeps(dir, {
        health,
        resolveModel: () => ({ model: "primary", fallback: "secondary", profile: "daily" }),
        runOnce: async ({ model }: { model: string }) => {
          calls.push(model + "@" + now);
          throw Object.assign(new Error("503 provider unavailable"), { isRetryable: false });
        },
      }));
      try {
        const result = await registry.runNow("once-model");
        assert.equal(result.ok, false);
        assert.deepEqual(calls, [0, 300_000, 600_000].flatMap(at => ["primary@" + at, "secondary@" + at]));
        assert.deepEqual(told, [1, 2, 3].map(attempt => ["once-model", attempt, "daily", "server"]));
        assert.equal((await loadRoutineJobs(dir)).some(record => record.name === "once-model"), false);
      } finally {
        registry.stop();
        await registry.drain();
      }
    }));

  it("retries a waiting routine with the models its profile has by then", () =>
    withDir("profile-edit-", async dir => {
      let now = 0;
      let model = "old";
      const calls: string[] = [];
      const health = new ProfileHealth(dir, async () => false, () => now, async ms => { now += ms; model = "new"; });
      await saveRoutineJobs(dir, [routineRecord({ name: "digest", prompt: "Report" })]);
      const registry = await setupRoutine(routineSetupDeps(dir, {
        health,
        resolveModel: () => ({ model, fallback: model + "-backup", profile: "daily" }),
        runOnce: async ({ model: used }: { model: string }) => {
          calls.push(used);
          if (used.startsWith("old")) throw Object.assign(new Error("503 provider unavailable"), { isRetryable: false });
          return { text: "done", steps: [] };
        },
      }));
      try {
        await registry.runNow("digest");
        assert.deepEqual(calls.slice(0, 3), ["old", "old-backup", "new"]);
        assert.ok(calls.slice(2).every(used => used === "new"));
        assert.equal(health.isDown("daily"), false);
      } finally {
        registry.stop();
        await registry.drain();
      }
    }));

  it("runs a routine with its own profile or its session's, and Dreaming always with the default", () =>
    withDir("profile-routine-", async dir => {
      const chat = createSession(dir, "Work");
      setSessionProfile(dir, chat.id, "work");
      setSessionProfile(dir, defaultSessionId(dir), "work");
      await saveRoutineJobs(dir, [
        routineRecord({ name: "digest", prompt: "Report", sessionId: chat.id }),
        routineRecord({ name: "notice", prompt: "", message: "Water the plants", schedule: { kind: "once", runAt: "2099-01-01T12:00:00Z" }, sessionId: chat.id }),
        defaultDreamingRecord(),
      ]);
      const used: string[] = [];
      const routineSyncRef: { fn?: (records: RoutineJobRecord[]) => void } = {};
      const registry = await setupRoutine(routineSetupDeps(dir, {
        routineSyncRef,
        resolveModel: (profile = "default") => ({ model: profile, fallback: "", profile }),
        runOnce: async ({ model }: { model: string }) => {
          used.push(model);
          return { text: "done", steps: [] };
        },
      }));
      const modelOf = async (name: string) => {
        used.length = 0;
        await registry.runNow(name);
        return [...new Set(used)];
      };
      const choice = async (name: string) => (await routineAgenda(dir, registry)).find(job => job.id === name)?.modelProfile;
      try {
        assert.equal(await choice("digest"), "");
        assert.deepEqual(await modelOf("digest"), ["work"]);
        routineSyncRef.fn!((await setRoutineProfile(dir, "digest", "cheap"))!);
        assert.equal(await choice("digest"), "cheap");
        assert.deepEqual(await modelOf("digest"), ["cheap"]);
        assert.deepEqual(await modelOf("dreaming"), ["default"]);
        for (const fixed of ["dreaming", "notice", "missing"]) {
          assert.equal(await choice(fixed), undefined);
          assert.equal(await setRoutineProfile(dir, fixed, "cheap"), undefined);
        }
      } finally {
        registry.stop();
        await registry.drain();
      }
    }));

  it("keeps cancellation and local failures out of availability checks", () =>
    withDir("profile-cancel-", async dir => {
      const health = new ProfileHealth(dir, async () => false);
      await assert.rejects(health.run("a", offline, "work", AbortSignal.abort()));
      await assert.rejects(health.run("a", async () => { throw new Error("Tool blocked"); }));
      assert.equal(health.isDown("a"), false);
    }));
});
