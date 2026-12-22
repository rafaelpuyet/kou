import { it } from "node:test";
import assert from "node:assert/strict";
import { SpeechGate } from "./speech-gate.js";

it("discards isolated noise", () => {
  const gate = new SpeechGate();
  assert.equal(gate.frame(true), "pending");
  const results = Array.from({ length: 5 }, () => gate.frame(false));
  assert.ok(results.includes("discarded"));
});

it("confirms nonconsecutive speech", () => {
  const gate = new SpeechGate();
  assert.equal(gate.frame(true), "pending");
  assert.equal(gate.frame(false), undefined);
  assert.equal(gate.frame(true), undefined);
  assert.equal(gate.frame(false), undefined);
  assert.equal(gate.frame(true), "confirmed");
});

it("clears state on reset", () => {
  const gate = new SpeechGate();
  gate.frame(true);
  gate.frame(false);
  gate.frame(true);
  gate.reset();
  assert.equal(gate.frame(false), undefined);
  assert.equal(gate.frame(true), "pending");
});

it("keeps the sliding window when speech starts at the edge of a noise burst", async () => {
  const gate = new SpeechGate();
  gate.frame(true);
  const pending = gate.pending;
  gate.frame(false);
  gate.frame(false);
  gate.frame(true);
  assert.equal(gate.frame(false), "discarded");
  await pending;
  assert.equal(gate.frame(true), "pending");
  assert.equal(gate.frame(true), "confirmed");
  assert.equal(gate.pending, undefined);
});
