import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MockLanguageModelV3 } from "ai/test";
import { appDesigner } from "../app/app-designer.js";
import { textStream } from "../app/turn/turn-test-helpers.js";
import { createUiTools } from "../tools/base-ui.js";
import { withRunScope } from "../tools/run-scope.js";
import { policyFor, runExecute, withDir } from "../testing/toolkit.js";
import { validateView, viewFormat } from "./rules.js";

type Out = Record<string, unknown>;
const rejects = (code: string, title = "Test"): string => validateView({ title, code }) ?? "";

/** A profile whose models answer what is given here, by name. */
function designerWith(answers: Record<string, string>, asked: string[] = []) {
  const [model = "", fallback = ""] = Object.keys(answers);
  return appDesigner({
    resolveModel: () => ({ model, fallback }),
    createProviderFor: (ref: string) => ({
      model: new MockLanguageModelV3({ doStream: async () => { asked.push(ref); return { stream: textStream(answers[ref] ?? "") }; } }),
    }),
  } as never);
}

describe("widget tool", () => {
  const draw = (answers: Record<string, string>, asked?: string[]) => withDir("kou-view-", async (dir) => {
    const shown: Out[] = [];
    const { widget } = createUiTools({ dataDir: dir, policy: policyFor(dir), designer: designerWith(answers, asked), ungated: true } as never);
    const scope = { sendRef: { used: false, silent: false }, viewRef: { fn: (view: Out) => { shown.push(view); } }, sessionId: "view" };
    const result = await withRunScope(scope as never, () => runExecute(widget, { title: "Options", brief: "A costs 5, B costs 7" })) as Out;
    return { result, shown };
  });

  it("shows what the designer drew from the brief and gives its code back", async () => {
    const { result, shown } = await draw({ main: '<!-- plan --><style>.a{}</style><div class="a"><i data-icon="clock"></i><i data-icon="nothing"></i>A</div>' });
    assert.equal(result["ok"], true);
    assert.deepEqual(shown, [{ title: "Options", code: `<!--own-card-->${String(result["html"])}`, format: "html" }]);
    assert.match(String(result["html"]), /^<style>\.a\{\}<\/style><div class="a"><i><svg [^>]+><path d="[^"]+"\/><\/svg><\/i>A<\/div>$/);
  });

  it("asks the backup model when the first answer cannot be shown, and shows nothing when both fail", async () => {
    const asked: string[] = [];
    const saved = await draw({ main: "<div><script>let cut = ", backup: "<div>B</div>" }, asked);
    assert.deepEqual([saved.shown.length, saved.result["html"], asked.at(-1)], [1, "<div>B</div>", "backup"]);
    const failed = await draw({ main: "I cannot draw", backup: '<img src="file:///C:/Users/example/photo.png">' });
    assert.deepEqual([failed.shown.length, failed.result["ok"]], [0, false]);
  });
});

describe("approval cards", () => {
  const card = (inside: string, texts = 'data-go="Send" data-ok="Sent to Ana" data-no="Not sent to Ana" data-more="Other details" data-all="Read it all"') =>
    `<div class="k" ${texts}>${inside}</div>`;
  const design = (answer: string, args: unknown, backup = "") => designerWith({ main: answer, backup }).approval({ tool: "mail.send", args });

  it("puts the exact values in by code, and adds what the design left out", async () => {
    const args = { to: ["ana@example.com"], body: "<b>Hi</b> & {{to}}", account_id: "acc_9", note: "bring ice" };
    const made = await design(card("<h4>Send it to Ana?</h4><small>{{to}}</small><p>{{body}}</p>"), args);
    assert.deepEqual([made?.go, made?.ok, made?.no], ["Send", "Sent to Ana", "Not sent to Ana"]);
    assert.match(made!.html, /<small>ana@example\.com<\/small><p>&lt;b&gt;Hi&lt;\/b&gt; &amp; \{\{to\}\}<\/p>/, "a value is text and is not read again");
    assert.match(made!.html, /<small>note<\/small>bring ice/);
    assert.doesNotMatch(made!.html, /acc_9|<details>/, "what nobody would recognise stays out");
    assert.match((await design(card("<h4>Delete it?</h4>"), { event_id: "ev_7" }))!.html, /ev_7/, "unless there is nothing else");
  });

  it("shows a long text whole, with its end folded", async () => {
    const body = "One more line of a long email. ".repeat(60).trim();
    const made = await design(card("<h4>Send it?</h4><p>{{body}}</p>"), { body });
    assert.match(made!.html, /<summary>Read it all<\/summary>/);
    assert.equal(made!.html.match(/One more line/g)?.length, 60);
  });

  it("discards a design that hides who receives it or what runs, or that could do more than show", async () => {
    const args = { to: "ana@example.com", bcc: "eve@example.com", command: "rm -rf build", image: "https://example.com/a.png" };
    const all = "{{to}} {{bcc}} {{command}}";
    assert.notEqual(await design(card(all), args), null);
    for (const [why, inside] of Object.entries({
      "hidden recipient": "{{to}} {{command}}",
      "altered command": "{{to}} {{bcc}} rm build",
      "recipient folded away": "{{to}} {{command}}<details><summary>More</summary>{{bcc}}</details>",
      "recipient written by hand": "{{to}} {{command}} eve@example.com",
      "recipient passed off as a picture": '{{to}} {{command}}<img src="{{bcc}}">',
      "command passed off as a picture": '{{to}} {{bcc}}<img src="{{command}}">',
      "unknown field": `${all} {{cc}}`,
      script: `${all}<script>alert(1)</script>`,
      link: `${all}<a href="https://example.com">x</a>`,
      unclosed: `${all}<div>`,
    })) assert.equal(await design(card(inside), args), null, why);
    const switches = await design(card("{{text}}"), { text: "Hi", public: true, retries: 3, webhook_url: "https://example.com/hook" });
    assert.equal(switches, null, "an address left out");
    const shown = await design(card('{{text}}<img src="{{webhook_url}}">'), { text: "Hi", public: true, retries: 3, webhook_url: "https://example.com/hook" });
    assert.match(shown!.html, /<\/small>true.*<\/small>3.*<\/small>https:\/\/example\.com\/hook/);
    assert.doesNotMatch(shown!.html, /<details>/, "nothing the person decides on is folded");
    const crowd = { recipientEmails: Array.from({ length: 14 }, (_, i) => `p${i}@example.com`) };
    const folded = (summary: string) => design(card(`<h4>Send it?</h4><details><summary>${summary}</summary>{{recipientEmails}}</details>`), crowd);
    assert.notEqual(await folded("See the 14 addresses"), null);
    assert.equal(await folded("See the 2 addresses"), null, "a folded list says how long it is");
    assert.equal(await design(card(`<details><summary>5</summary><details><summary>1</summary></details>{{command}}</details>{{to}}{{bcc}}`), args), null, "nested folds");
    const foreign = await design(card(`${all}<img src="https://tracker.example.net/p.png"><p style="display:none">x</p><img src="{{image}}" onerror="x()">`), args);
    assert.doesNotMatch(foreign!.html, /tracker|style="|onerror/);
    assert.match(foreign!.html, /<img src="https:\/\/example\.com\/a\.png">/);
    assert.notEqual(await design("no card", args, card(all)), null, "the backup model gets its turn");
  });
});

describe("view rules", () => {
  it("accepts HTML, CSS, JavaScript, external resources, forms and SVG", () => {
    const code = `<script src="https://cdn.example.test/chart.js"></script><link rel="stylesheet" href="https://fonts.example.test/a.css"><style>@import url("https://example.test/theme.css");.grid{display:grid}</style><script>const ready = { ok: true };</script><div class="grid" style="color: var(--kou-accent)">ok</div><form data-prompt="Book {when}"><input name="when" type="date"><button type="submit">Book</button></form>`;
    assert.equal(validateView({ title: "Dashboard", code }), undefined);
    assert.deepEqual(
      [viewFormat(code), viewFormat('  <svg viewBox="0 0 10 10"></svg>'), viewFormat("<div><svg></svg></div>")],
      ["html", "svg", "html"],
    );
    assert.equal(validateView({ title: "Remote", code: '<img src="https://example.test/photo.png">' }), undefined);
  });

  it("rejects empty views, local file references and oversized code", () => {
    assert.match(rejects("<p>ok</p>", "  "), /title is empty/);
    assert.match(rejects("  "), /code is empty/);
    assert.match(rejects('<img src="file:///C:/Users/example/photo.png">'), /local file references/);
    assert.match(rejects('<a href="file:///C:/Users/example/secret.txt">secret</a>'), /local file references/);
    assert.match(rejects('<div style="background:url(file:///C:/Users/example/photo.png)"></div>'), /local file references/);
    const big = `<div>${"x".repeat(200_001)}</div>`;
    const reason = rejects(big);
    assert.match(reason, /code exceeds 200000 characters/);
    assert.match(reason, new RegExp(String(big.length)));
  });
});
