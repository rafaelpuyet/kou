// Field detection: the session model reads what the page declares and decides which boxes are
// credential fields. When it cannot answer, or answers about another page, the heuristics stand
// in: a fill never depends on the model being up.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Page } from "patchright";
import { parseFieldVerdicts } from "./classifier.js";
import { detectFields } from "./detector.js";
import type { RawField } from "./detector.js";

function field(over: Partial<RawField>): RawField {
  return {
    selector: "input", tag: "input", type: "text", autocomplete: "", name: "", id: "",
    placeholder: "", pattern: "", options: [], box: { x: 0, y: 0, width: 10, height: 10 }, form: 0, ...over,
  };
}

// "card_code" is a security code the name heuristics do not know: only the model names it.
const PAGE: RawField[] = [
  field({ selector: "#user", name: "user" }),
  field({ selector: "#pw", name: "pw", type: "password" }),
  field({ selector: "#code", name: "card_code", placeholder: "Código de seguridad" }),
];

/** A page that is only its facts: no browser, no navigation. */
function pageOf(raw: RawField[]): Page {
  return { evaluate: async (payload: unknown) => (typeof payload === "string" ? undefined : raw) } as unknown as Page;
}

describe("credential field detection", () => {
  it("fills what the model names, including a field the heuristics cannot read", async () => {
    const seen: unknown[] = [];
    const found = await detectFields(pageOf(PAGE), async (facts) => {
      seen.push(facts);
      return ["identifier", "password", "card-cvv"];
    });
    assert.deepEqual(found.map((f) => [f.selector, f.fieldType]), [
      ["#user", "identifier"], ["#pw", "password"], ["#code", "card-cvv"],
    ]);
    assert.equal(Object.keys((seen[0] as Array<Record<string, unknown>>)[0]!).includes("value"), false, "the model sees declarations only");
  });

  it("falls back to heuristics when the model fails or answers about another page", async () => {
    const down = await detectFields(pageOf(PAGE), async () => { throw new Error("provider down"); });
    assert.deepEqual(down.map((f) => f.selector), ["#user", "#pw"]);
    const wrong = await detectFields(pageOf(PAGE), async () => ["password"]);
    assert.deepEqual(wrong.map((f) => f.selector), ["#user", "#pw"]);
  });
});

describe("the model's answer", () => {
  it("parses one verdict per field, tolerating aliases and prose, and refuses a wrong shape", () => {
    assert.deepEqual(parseFieldVerdicts('Here it is: ["username", "pass", "cvc"] done', 3), ["identifier", "password", "card-cvv"]);
    assert.deepEqual(parseFieldVerdicts('["identifier","none","card-cvv"]', 3), ["identifier", null, "card-cvv"]);
    assert.equal(parseFieldVerdicts('["password"]', 3), null);
    assert.equal(parseFieldVerdicts('["password","password","otp"]', 3), null);
  });
});
