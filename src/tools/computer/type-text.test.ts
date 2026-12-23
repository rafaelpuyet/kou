import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { restoreForegroundWindow } from "./backend.js";
import type { ComputerBackend } from "./backend.js";
import { typeText } from "./type-text.js";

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
    assert.ok(bursts.every((part) => part.length <= 32));
    bursts.length = 0;
    const typing = typeText(backend, long, undefined, 7);
    current = 8;
    await assert.rejects(() => typing, /lost focus after 32 of/);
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
