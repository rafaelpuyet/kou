import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { restoreForegroundWindow } from "./backend.js";
import type { ComputerBackend } from "./backend.js";
import { createDictationHandlers } from "../../app/app-dictation.js";
import type { ClipboardLoan } from "./paste-text.js";
import { typeText } from "./type-text.js";
import type { ComputerController } from "./index.js";

function recordingBackend(over: Partial<ComputerBackend> = {}) {
  const events: Array<{ unit: number; down: boolean }> = [];
  const backend = {
    platform: "win32",
    available: () => true,
    unicode: (unit: number, down: boolean) => { events.push({ unit, down }); },
    text: (text: string) => {
      for (let i = 0; i < text.length; i += 1) {
        const unit = text.charCodeAt(i) === 0x0a ? 0x0d : text.charCodeAt(i);
        events.push({ unit, down: true }, { unit, down: false });
      }
    },
    ...over,
  } as unknown as ComputerBackend;
  return { backend, events };
}

describe("typeText", () => {
  it("types text mapping newlines to carriage returns", async () => {
    const { backend, events } = recordingBackend();
    assert.equal(await typeText(backend, "aé\r\nb\nc"), 6);
    assert.deepEqual(events.filter((event) => event.down).map((event) => event.unit), [97, 0xe9, 0x0d, 98, 0x0d, 99]);
  });

  it("feeds a long text in bursts the window can absorb and stops if it loses the foreground", async () => {
    let current = 7;
    const bursts: string[] = [];
    const { backend } = recordingBackend({
      foregroundWindow: () => current,
      text: (part) => { bursts.push(part); },
    });
    const long = "transcripción ".repeat(20);
    await typeText(backend, long, undefined, 7);
    assert.equal(bursts.join(""), long);
    assert.ok(bursts.every((part) => part.length <= 8));
    bursts.length = 0;
    const typing = typeText(backend, long, undefined, 7);
    current = 8;
    await assert.rejects(() => typing, /lost focus after 1 of/);
    assert.equal(bursts.length, 1);
  });

  it("aborts before typing anything when the signal is already aborted", async () => {
    const { backend, events } = recordingBackend();
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(() => typeText(backend, "hola", controller.signal), { name: "AbortError" });
    assert.equal(events.length, 0);
  });

  it("restores the captured window as foreground, retrying until it takes focus", async () => {
    let current = 10;
    let attempts = 0;
    const { backend } = recordingBackend({
      foregroundWindow: () => current,
      focusWindow: (handle) => {
        attempts += 1;
        if (attempts >= 3) current = handle;
        return current === handle;
      },
    });
    assert.equal(await restoreForegroundWindow(backend, 99), true);
    assert.deepEqual([current, attempts >= 3], [99, true]);
  });
});

describe("dictation insertion", () => {
  const VK_V = 0x56;

  function dictation(over: Partial<ComputerBackend>, options: { insertLimitMs?: number; putMs?: number; loan?: boolean } = {}) {
    const keys: number[] = [];
    const typed: string[] = [];
    const clipboard: Array<string | number> = [];
    const { backend } = recordingBackend({
      foregroundWindow: () => 7,
      focusWindow: () => true,
      pastesWithCtrlV: () => true,
      modifiersHeld: () => false,
      key: (vk, down) => { if (down) keys.push(vk); },
      text: (text) => { typed.push(text); },
      ...over,
    });
    const loan: ClipboardLoan = {
      put: async (text) => {
        await new Promise((resolve) => setTimeout(resolve, options.putMs ?? 0));
        clipboard.push(text);
        return true;
      },
      giveBack: (afterMs) => { clipboard.push(afterMs); },
    };
    const type = createDictationHandlers({
      voice: {} as never,
      computer: { backend, isAvailable: () => true } as unknown as ComputerController,
      ...(options.insertLimitMs === undefined ? {} : { insertLimitMs: options.insertLimitMs }),
      borrow: async () => (options.loan === false ? null : loan),
    }).type!;
    return { type, keys, typed, clipboard };
  }

  it("pastes at once when the shortcut keys are up and gives the clipboard back later", async () => {
    let checks = 0;
    const { type, keys, typed, clipboard } = dictation({ modifiersHeld: () => (checks += 1) < 3 });
    assert.deepEqual(await type("hola mundo", { window: 7 }), { ok: true, text: "hola mundo" });
    assert.deepEqual([keys.at(-1), typed, checks], [VK_V, [], 3]);
    assert.equal(clipboard[0], "hola mundo");
    assert.ok(Number(clipboard[1]) >= 1_000);
  });

  it("types when the clipboard cannot be lent or the window does not paste", async () => {
    for (const { type, keys, typed, clipboard } of [dictation({}, { loan: false }), dictation({ pastesWithCtrlV: () => false })]) {
      assert.equal((await type("hola mundo", { window: 7 })).ok, true);
      assert.deepEqual([typed.join(""), keys, clipboard], ["hola mundo", [], []]);
    }
  });

  it("gives the clipboard back without pasting when the limit passes or the window changes", async () => {
    const late = dictation({}, { insertLimitMs: 150, putMs: 300 });
    assert.deepEqual(await late.type("hola", { window: 7 }), { ok: false, error: "inserting the text took too long" });
    assert.deepEqual([late.keys, late.typed, late.clipboard], [[], [], ["hola", 0]]);

    let current = 7;
    const moved = dictation({ foregroundWindow: () => current, modifiersHeld: () => { current = 8; return false; } });
    assert.equal((await moved.type("hola", { window: 7 })).ok, false);
    assert.deepEqual([moved.keys, moved.typed, moved.clipboard], [[], [], ["hola", 0]]);
  });

  it("stops typing for good at the limit or when nobody waits, and says part was written", async () => {
    const slow = (): void => { const until = Date.now() + 60; while (Date.now() < until); };
    const limited = dictation({ text: (text) => { slow(); limited.typed.push(text); } }, { insertLimitMs: 300, loan: false });
    assert.deepEqual(await limited.type("hola ".repeat(50), { window: 7 }), { ok: false, error: "inserting the text took too long", partial: true });
    const written = limited.typed.length;
    assert.ok(written > 0 && limited.typed.every((part) => part.length === 1 || part === limited.typed[1]));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(limited.typed.length, written);

    const closed = new AbortController();
    const left = dictation({ text: () => closed.abort() }, { loan: false });
    assert.equal((await left.type("hola mundo", { window: 7, signal: closed.signal })).ok, false);
  });
});
