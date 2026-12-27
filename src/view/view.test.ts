import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { allowTools, runExecute, withDir } from "../testing/toolkit.js";
import { updateViewContext, withRunScope, type ViewRef } from "../tools/run-scope.js";
import { VIEW_RULES_END, VISTA_RULES, validateView, viewFormat } from "./rules.js";

type Out = Record<string, unknown>;
const scope = (viewRef: ViewRef, sessionId: string) => ({ sendRef: { used: false, silent: false }, viewRef, sessionId });
const rejects = (code: string, title = "Test"): string => validateView({ title, code }) ?? "";

describe("widget tool", () => {
  it("returns the rules instead of drawing until they are in context, then draws", () =>
    withDir("kou-view-", async (dir) => {
      let shown = 0;
      const tools = allowTools(dir);
      assert.ok("widget" in tools && !("view" in tools), "only the widget tool is exposed");
      const ref: ViewRef = { fn: () => { shown += 1; } };
      const show = (title: string, code: string) => runExecute(tools["widget"], { action: "show", title, code }) as Promise<Out>;

      await withRunScope(scope(ref, "view-one"), async () => {
        updateViewContext([{ role: "user", content: VISTA_RULES }]);
        const first = await show("The table", "<div>hello</div>");
        assert.equal(first["ok"], false);
        assert.match(String(first["rules"]), /# Widgets/);
        assert.equal(shown, 0, "nothing is drawn without the rules in context");

        const includeRules = (rules: string) => updateViewContext([{ role: "tool", content: [{
          type: "tool-result", toolName: "widget", toolCallId: "rules", output: { type: "json", value: { rules } },
        }] }]);
        includeRules(String(first["rules"]));
        const second = await show("The table", "<div>hello</div>");
        assert.deepEqual([second["ok"], shown], [true, 1], "with the rules in context it draws");

        const rules = (await runExecute(tools["widget"], { action: "rules" })) as Out;
        assert.equal(rules["action"], "rules");
        const rulesText = String(rules["rules"]);
        for (const pattern of [
          /# Widgets/,
          /A widget is an interactive component in the conversation/,
          /understand, decide, manipulate or copy in parts/,
          /Use local controls to explore data already present\./,
          /A card is a snapshot\./,
          /<form data-prompt=/,
          /fetch, XMLHttpRequest, WebSocket/,
          /Local files and file:\/\/ URLs are not available/,
          /Keep the wording short, as in a chat message/,
          /stays complete, in order and clearly separated so each piece can be copied on its own/,
          /keep the\s+first piece visible and fold the rest/,
          /finished, high-quality piece of interface design inside the chat, never a rough/,
          /Quality is part of the\s+answer: check hierarchy, typography, spacing, alignment, contrast, states and both themes/,
        ]) {
          assert.match(rulesText, pattern);
        }
        assert.equal(rulesText.match(/Keep actions few and clear/g)?.length, 1, "actions guidance appears once");
        assert.ok(rulesText.trimEnd().endsWith(VIEW_RULES_END));
        assert.doesNotMatch(rulesText, /## Examples|Agenda card:|Dashboard:|<article>/);

        const local = await show("Local", '<img src="file:///C:/Users/example/photo.png">');
        assert.equal(local["ok"], false);
        assert.match(String(local["error"]), /local file references/);
        assert.equal(shown, 1, "rejected views are not drawn");

        const truncated = VISTA_RULES.slice(0, 300);
        assert.ok(truncated.includes("# Widgets") && !truncated.includes(VIEW_RULES_END));
        includeRules(truncated);
        const afterTruncation = await show("After compaction", "<p>A or B</p>");
        assert.equal(afterTruncation["ok"], false, "truncated rules do not count as loaded");
        assert.match(String(afterTruncation["error"]), /Missing rules/);
        assert.match(String(afterTruncation["rules"]), /# Widgets/);
        assert.equal(shown, 1);
      });
    }));
});

describe("view rules", () => {
  it("ignores tool outputs that cannot be serialized when checking whether rules are in context", () => {
    const circular: Record<string, unknown> = {};
    circular["self"] = circular;
    const state: {
      sendRef: { used: boolean; silent: boolean };
      viewRef: ViewRef;
      sessionId: string;
      viewRulesInContext?: boolean;
    } = { sendRef: { used: false, silent: false }, viewRef: {}, sessionId: "view-bad" };
    withRunScope(state, () => {
      assert.doesNotThrow(() =>
        updateViewContext([
          { role: "tool", content: [{ type: "tool-result", toolName: "widget", toolCallId: "circular", output: circular }] },
          { role: "tool", content: [{ type: "tool-result", toolName: "widget", toolCallId: "bigint", output: { value: 1n } }] },
        ] as never),
      );
      assert.equal(state.viewRulesInContext, false);
    });
  });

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
