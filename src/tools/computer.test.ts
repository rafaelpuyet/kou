import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { allowTools, runExecute, withDir } from "../testing/toolkit.js";
import { Policy } from "./policy.js";
import { withRunScope } from "./run-scope.js";
import { PushChannel } from "../gateway/push/channel.js";
import { ComputerController } from "./computer/index.js";
import type { ComputerBackend, MouseButton, ScreenCapture } from "./computer/index.js";

class FakeBackend implements ComputerBackend {
  readonly platform: NodeJS.Platform;
  screen = { width: 100, height: 50 };
  cursor = { x: 10, y: 20 };
  events: Array<Record<string, unknown>> = [];
  pixels: Buffer | null = null;
  failMove = false;
  onEvent?: () => void;
  private availableFlag: boolean;

  constructor(opts: { platform?: NodeJS.Platform; available?: boolean } = {}) {
    this.platform = opts.platform ?? "win32";
    this.availableFlag = opts.available ?? true;
  }

  available = () => this.availableFlag;
  foregroundWindow = () => null;
  focusWindow = () => false;
  screenSize = () => this.screen;
  cursorPosition = () => this.cursor;
  wheel = (deltaX: number, deltaY: number) => { this.events.push({ type: "wheel", deltaX, deltaY }); };
  key = (vk: number, down: boolean, extended: boolean) => { this.events.push({ type: "key", vk, down, extended }); };
  unicode = (codeUnit: number, down: boolean) => { this.events.push({ type: "unicode", codeUnit, down }); };
  moveTo = (x: number, y: number) => { this.onEvent?.(); if (this.failMove) throw new Error("move failed"); this.events.push({ type: "move", x, y }); };
  button = (button: MouseButton, down: boolean) => { this.onEvent?.(); this.events.push({ type: "button", button, down }); };

  text = (text: string) => {
    for (let i = 0; i < text.length; i += 1) {
      const codeUnit = text.charCodeAt(i) === 0x0a ? 0x0d : text.charCodeAt(i);
      this.events.push({ type: "unicode", codeUnit, down: true }, { type: "unicode", codeUnit, down: false });
    }
  };

  captureScreen = (): ScreenCapture => {
    this.events.push({ type: "capture" });
    return { width: this.screen.width, height: this.screen.height, bgra: this.pixels ?? Buffer.alloc(this.screen.width * this.screen.height * 4, 255) };
  };
}

const SEES = { vision: true, audio: false, video: false };
const withoutCapture = (events: Array<Record<string, unknown>>) => events.filter((event) => event.type !== "capture");

function toolFor(
  dir: string,
  backend: FakeBackend,
  opts: { capabilities?: { vision: boolean; audio: boolean; video: boolean } } = {},
) {
  const controller = new ComputerController(backend);
  return { controller, tool: allowTools(dir, { computer: controller, ...opts })["computer"] };
}

describe("computer tool", () => {
  it("sends mouse, drag, scroll, key and text actions, then saves a screenshot", () =>
    withDir("kou-computer-", async (dir) => {
      const backend = new FakeBackend();
      const { tool, controller } = toolFor(dir, backend, { capabilities: SEES });
      const clicked = (await runExecute(tool, { actions: [{ type: "click", x: 99, y: 49 }] })) as { results: Array<{ type: string; x: number; y: number; button: string }> };
      assert.deepEqual(clicked.results, [{ type: "click", x: 99, y: 49, button: "left" }]);
      assert.deepEqual(withoutCapture(backend.events), [
        { type: "move", x: 99, y: 49 }, { type: "button", button: "left", down: true }, { type: "button", button: "left", down: false },
      ]);
      assert.equal(backend.events.at(-1)?.type, "capture", "a screenshot follows the last action");
      backend.events = [];
      const atCursor = (await runExecute(tool, { actions: [{ type: "click" }] })) as { results: Array<{ x: number; y: number }> };
      assert.deepEqual([atCursor.results[0]?.x, atCursor.results[0]?.y], [10, 20]);
      assert.deepEqual(withoutCapture(backend.events).map((event) => event.type), ["button", "button"]);
      await assert.rejects(runExecute(tool, { actions: [{ type: "click", x: 5 }] }), /click requires both x and y/);
      await assert.rejects(runExecute(tool, { actions: [{ type: "click", x: 100, y: 10 }] }), /out of bounds for the primary screen/);
      await assert.rejects(runExecute(tool, { actions: [{ type: "move", x: 1, y: 50 }] }), /out of bounds for the primary screen/);
      assert.deepEqual([controller.isActive(), controller.isBusy()], [false, false]);

      backend.events = [];
      await runExecute(tool, { actions: [{ type: "drag", fromX: 1, fromY: 2, toX: 3, toY: 4, durationMs: 0 }] });
      assert.deepEqual(withoutCapture(backend.events).map((event) => event.type), ["move", "button", "move", "button"]);
      backend.events = [];
      const dragged = (await runExecute(tool, {
        actions: [{ type: "drag", path: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }], durationMs: 0 }],
      })) as { results: Array<{ points?: number; fromX: number; toY: number }> };
      assert.deepEqual([dragged.results[0]?.points, dragged.results[0]?.fromX, dragged.results[0]?.toY], [3, 0, 10]);
      assert.deepEqual(withoutCapture(backend.events).map((event) => event.type), ["move", "button", "move", "move", "button"]);

      backend.events = [];
      await runExecute(tool, { actions: [{ type: "scroll", deltaY: 25 }, { type: "scroll", x: 5, y: 6, deltaY: 0, deltaX: 1 }] });
      assert.deepEqual(withoutCapture(backend.events), [
        { type: "wheel", deltaX: 0, deltaY: 20 }, { type: "move", x: 5, y: 6 }, { type: "wheel", deltaX: 1, deltaY: 0 },
      ]);

      backend.events = [];
      await runExecute(tool, { actions: [{ type: "keypress", keys: ["CTRL", "C"] }] });
      assert.deepEqual(withoutCapture(backend.events), [
        { type: "key", vk: 0x11, down: true, extended: false },
        { type: "key", vk: 0x43, down: true, extended: false },
        { type: "key", vk: 0x43, down: false, extended: false },
        { type: "key", vk: 0x11, down: false, extended: false },
      ]);
      backend.events = [];
      await runExecute(tool, { actions: [{ type: "click", x: 5, y: 6, keys: ["SHIFT"] }] });
      assert.deepEqual(withoutCapture(backend.events).map((event) => event.type), ["key", "move", "button", "button", "key"]);

      backend.events = [];
      const doubleClicked = (await runExecute(tool, { actions: [{ type: "double_click", x: 5, y: 6 }] })) as { results: Array<{ count?: number }> };
      assert.deepEqual([doubleClicked.results[0]?.count, withoutCapture(backend.events).filter((event) => event.type === "button").length], [2, 4]);

      backend.events = [];
      const typed = (await runExecute(tool, { actions: [{ type: "type", text: "a\n😀" }] })) as { results: Array<{ chars: number }> };
      assert.deepEqual([typed.results[0]?.chars, withoutCapture(backend.events).filter((event) => event.down).map((event) => event.codeUnit)], [4, [0x61, 0x0d, 0xd83d, 0xde00]]);

      backend.screen = { width: 2, height: 2 };
      backend.pixels = Buffer.from([0, 0, 255, 255, 0, 255, 0, 255, 255, 0, 0, 255, 255, 255, 255, 255]);
      backend.events = [];
      const shot = (await runExecute(tool, { actions: [{ type: "wait", ms: 0 }, { type: "screenshot" }] })) as {
        results: Array<{ type: string }>;
        path: string;
        bytes: number;
        width: number;
        height: number;
        media?: Array<{ path: string; mime: string }>;
        note?: string;
      };
      assert.deepEqual(shot.results.map((item) => item.type), ["wait", "screenshot"]);
      assert.equal(backend.events.length, 1, "only the final screenshot is captured");
      assert.deepEqual([shot.width, shot.height, shot.note, shot.media], [2, 2, undefined, [{ path: shot.path, mime: "image/png" }]]);
      assert.match(shot.path, /scratch[\\/]screenshots[\\/]shot-\d+\.png$/);
      assert.ok(shot.path.startsWith(join(dir, "scratch", "screenshots")));
      const saved = await readFile(shot.path);
      assert.deepEqual([saved.byteLength, saved.readUInt32BE(16), saved.readUInt32BE(20)], [shot.bytes, 2, 2]);
    }));

  it("returns the image only when the model sees, and requires Windows with a desktop", () =>
    withDir("kou-computer-", async (dir) => {
      const backend = new FakeBackend();
      const textOnly = { vision: false, audio: false, video: false };
      const plain = (await runExecute(toolFor(dir, backend, { capabilities: textOnly }).tool, { actions: [{ type: "move", x: 1, y: 1 }] })) as { path: string; media?: unknown; note?: string };
      assert.deepEqual([plain.path.endsWith(".png"), plain.media, plain.note], [true, undefined, "model does not support vision"]);
      const unknown = (await runExecute(toolFor(dir, backend).tool, { actions: [{ type: "move", x: 1, y: 1 }] })) as { media?: unknown; note?: string };
      assert.deepEqual([Array.isArray(unknown.media), unknown.note], [true, undefined], "unknown vision tries the screenshot");
      const scoped = await withRunScope(
        { sendRef: { used: false, silent: false }, capabilities: SEES },
        () => runExecute(toolFor(dir, backend).tool, { actions: [{ type: "move", x: 1, y: 1 }] }),
      ) as { media?: unknown; note?: string };
      assert.deepEqual([Array.isArray(scoped.media), scoped.note], [true, undefined], "the run's chosen model capabilities override the boot default");
      await assert.rejects(
        runExecute(toolFor(dir, new FakeBackend({ platform: "linux" }), { capabilities: SEES }).tool, { actions: [{ type: "move", x: 1, y: 1 }] }),
        /local Windows desktop session.*Docker, remote or headless/,
      );
      await assert.rejects(
        runExecute(toolFor(dir, new FakeBackend({ available: false }), { capabilities: SEES }).tool, { actions: [{ type: "move", x: 1, y: 1 }] }),
        /no interactive desktop or GDI display/,
      );
    }));

  it("rejects concurrent actions, tracks turn status, resets state on failure, and aborts", () =>
    withDir("kou-computer-", async (dir) => {
      const backend = new FakeBackend();
      const { tool, controller } = toolFor(dir, backend, { capabilities: SEES });
      let activeDuringAction = false;
      backend.onEvent = () => { activeDuringAction = controller.isActive(); };
      const first = runExecute(tool, { actions: [{ type: "wait", ms: 100 }] });
      await new Promise((resolve) => setTimeout(resolve, 20));
      await assert.rejects(runExecute(tool, { actions: [{ type: "move", x: 1, y: 2 }] }), /computer is busy: another task is controlling the computer/);
      assert.equal(controller.isActive(), true);
      await first;
      assert.deepEqual([controller.isActive(), controller.isBusy()], [false, false]);
      await runExecute(tool, { actions: [{ type: "move", x: 1, y: 2 }] });
      assert.deepEqual([activeDuringAction, controller.isActive()], [true, false]);

      backend.failMove = true;
      await assert.rejects(runExecute(tool, { actions: [{ type: "move", x: 1, y: 2 }] }), /move failed/);
      assert.deepEqual([controller.isActive(), controller.isBusy()], [false, false]);
      backend.failMove = false;

      const turn = controller.beginTurn();
      assert.equal(controller.status().active, false);
      await withRunScope({ sendRef: { used: false, silent: false }, computerTurn: turn }, () => runExecute(tool, { actions: [{ type: "move", x: 1, y: 2 }] }));
      assert.deepEqual([controller.isActive(), controller.status().active], [false, true]);
      const other = controller.beginTurn();
      controller.endTurn(other);
      assert.equal(controller.status().active, true);
      controller.endTurn(turn);
      assert.equal(controller.status().active, false);

      const waitAbort = new AbortController();
      setTimeout(() => waitAbort.abort(), 10);
      await assert.rejects(runExecute(tool, { actions: [{ type: "wait", ms: 5000 }] }, { abortSignal: waitAbort.signal }), /aborted/);
      assert.deepEqual([controller.isActive(), controller.isBusy()], [false, false]);
      const dragAbort = new AbortController();
      setTimeout(() => dragAbort.abort(), 10);
      backend.events = [];
      await assert.rejects(
        runExecute(tool, { actions: [{ type: "drag", fromX: 0, fromY: 0, toX: 50, toY: 40, durationMs: 2000 }] }, { abortSignal: dragAbort.signal }),
        /aborted/,
      );
      assert.deepEqual([backend.events.at(-1)?.type, backend.events.at(-1)?.down], ["button", false]);
      assert.deepEqual([controller.isActive(), controller.isBusy()], [false, false]);
    }));
});

describe("computer policy and status route", () => {
  it("allows computer by default and honors configured tool rules", () => {
    const verdict = new Policy({ dataDir: "." }).check("computer", { action: "click", x: 1, y: 1 });
    assert.deepEqual([verdict.decision, verdict.mode], ["allow", "auto"]);
    assert.equal(new Policy({ dataDir: ".", toolRules: { computer: "ask" } }).check("computer", { action: "click" }).mode, "ask");
    assert.equal(new Policy({ dataDir: ".", toolRules: { computer: "deny" } }).check("computer", { action: "click" }).decision, "deny");
  });

  it("serves GET /computer/status behind device auth", () =>
    withDir("kou-computer-status-", async (dir) => {
      const channel = new PushChannel({ port: 0, host: "127.0.0.1", dataDir: dir, printPairing: false, computer: () => ({ active: true, available: true }) });
      const base = `http://127.0.0.1:${await channel.listen()}`;
      try {
        assert.equal((await fetch(`${base}/computer/status`)).status, 401);
        const pair = await fetch(`${base}/pair`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: channel.store.newPairCode(), name: "Test desktop" }),
        });
        assert.equal(pair.status, 200);
        const { token } = (await pair.json()) as { token: string };
        const response = await fetch(`${base}/computer/status`, { headers: { authorization: `Bearer ${token}` } });
        assert.deepEqual([response.status, await response.json()], [200, { active: true, available: true }]);
      } finally {
        channel.stop();
      }
    }));
});
