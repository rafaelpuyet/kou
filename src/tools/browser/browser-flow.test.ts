// The browser flow: one profile, one tab per run. A subagent browsing must never
// move the page under the agent that is talking to the person, and the cookies and
// logins are the same for everyone.
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LanguageModel } from "ai";
import { MockLanguageModelV3, convertArrayToReadableStream } from "ai/test";
import { BrowserSession, IDLE_PAGE_MS, browserLaunchOptions, browserUserAgent, browserUserAgentMetadata } from "./browser.js";
import { browserLaunchArgs } from "./launch.js";
import { setupPage } from "./session-pages.js";
import { Policy } from "../policy.js";
import type { ProtectedField } from "./session-protection.js";
import { withNonInteractiveScope, withRunScope } from "../run-scope.js";
import { allowTools, auditLog, runExecute, untrustedPayload } from "../../testing/toolkit.js";
import { tmpDir } from "../../testing/tmp.js";

const dirForTest = (): string => tmpDir("kou-browser-");
type Tool = (args: Record<string, unknown>) => Promise<Record<string, unknown>>;

const noop = async (): Promise<void> => undefined;

function fakeBrowser(dialog?: { type: string; message: string }): { browser: unknown; created: Array<{ closed: boolean; context: () => unknown }> } {
  const created: Array<{ closed: boolean; context: () => unknown }> = [];
  let onDialog: ((d: { type: () => string; message: () => string; accept: () => Promise<void>; dismiss: () => Promise<void> }) => void) | undefined;
  const context: Record<string, unknown> = {
    newPage: async () => {
      let onDocument: (() => void) | undefined;
      const page = {
        closed: false, lastValue: "",
        isClosed: () => page.closed,
        close: async () => { page.closed = true; },
        setDefaultTimeout: noop, addInitScript: noop, addStyleTag: noop, waitForLoadState: noop, setInputFiles: noop, hover: noop, waitForTimeout: noop, goBack: noop,
        context: () => context,
        frames: () => [page],
        url: () => "https://example.test/login",
        title: async () => "Ingresar",
        goto: async () => {
          onDocument?.();
          return { status: () => 200 };
        },
        textContent: async () => "usuario y clave",
        innerText: async () => "usuario y clave visible",
        $: async () => null,
        screenshot: async () => Buffer.from([137, 80, 78, 71]),
        evaluateHandle: async () => ({ evaluate: async () => "Ingresar" }),
        evaluate: async (fn?: unknown) => {
          const source = String(fn);
          if (source.includes("querySelectorAll")) return { items: [{ tag: "button", role: "button", label: "Entrar", selector: "#login" }], total: 1 };
          return source.includes("scrollBy") ? [0, 1000] : "Ingresar";
        },
        click: async () => {
          if (onDialog !== undefined && dialog !== undefined) {
            await onDialog({ type: () => dialog.type, message: () => dialog.message, accept: noop, dismiss: noop });
          }
        },
        fill: async (_selector: string, value: string) => { page.lastValue = value; },
        inputValue: async () => page.lastValue,
        selectOption: async (_selector: string, value: string) => [value],
        mouse: { wheel: noop, click: noop },
        keyboard: { press: noop },
        on: (event: string, handler: typeof onDialog) => {
          if (event === "dialog") onDialog = handler;
          if (event === "domcontentloaded") onDocument = handler as unknown as () => void;
        },
        off: () => { onDialog = undefined; },
      };
      created.push(page);
      return page;
    },
  };
  return { browser: { contexts: () => [context], isConnected: () => true, close: noop }, created };
}

const session = (fake: { browser: unknown }): BrowserSession => new BrowserSession({}, { connect: async () => fake.browser as never });
const browserTool = (extra: Record<string, unknown> = {}, dir = dirForTest()): Tool => {
  const tool = allowTools(dir, extra)["browser"];
  return async (args) => untrustedPayload(await runExecute(tool, args)) as Record<string, unknown>;
};

function answerModel(raw: string): LanguageModel {
  const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
  return new MockLanguageModelV3({
    doGenerate: async () => ({ content: [{ type: "text" as const, text: raw }], finishReason: { unified: "stop" as const, raw: "stop" }, usage, warnings: [] }),
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: "stream-start" as const, warnings: [] },
        { type: "text-start" as const, id: "t0" },
        { type: "text-delta" as const, id: "t0", delta: raw },
        { type: "text-end" as const, id: "t0" },
        { type: "finish" as const, usage, finishReason: { unified: "stop" as const, raw: "stop" } },
      ]),
    }),
  }) as unknown as LanguageModel;
}

describe("the browser", () => {
  it("gives every run and subagent its own tab over the same profile", async () => {
    const fake = fakeBrowser();
    const browser = session(fake);
    const a = await browser.getPage("run-a");
    const b = await browser.getPage("run-b");
    assert.notEqual(a, b, "two runs never share a tab");
    assert.equal(await browser.getPage("run-a"), a, "a run keeps its own tab between calls");
    assert.equal(a.context(), b.context(), "the profile is shared: cookies and logins are the same");

    const tool = browserTool({ browser });
    const chat = { sendRef: { used: false, silent: false }, sessionId: "chat-1" };
    await withRunScope(chat, () => tool({ action: "find" }));
    await withRunScope(chat, () => withNonInteractiveScope(() => tool({ action: "find" }), "subagent-9"));
    assert.equal(fake.created.length, 4, "chat and child each opened their own tab");
  });

  it("keeps ten tabs, closes the least recently used, and sweeps idle tabs", async () => {
    mock.timers.enable({ apis: ["Date"] });
    try {
      const fake = fakeBrowser();
      const browser = session(fake);
      const pages: Array<{ isClosed: () => boolean }> = [];
      for (let i = 0; i < 10; i += 1) pages.push(await browser.getPage("run-" + i));
      await browser.getPage("run-0");
      await browser.getPage("run-10");
      assert.deepEqual([pages[0]!.isClosed(), pages[1]!.isClosed(), pages[9]!.isClosed()], [false, true, false], "the idle tab goes, not the one in use");
      assert.equal(fake.created.length, 11, "eleven runs, eleven tabs, ten kept");

      const old = await browser.getPage("old");
      mock.timers.tick(IDLE_PAGE_MS + 60_000);
      assert.deepEqual([await browser.sweep(), old.isClosed()], [10, true], "tabs untouched for hours are swept");
    } finally {
      mock.timers.reset();
    }
  });

  it("lists refs with role and label and reads only visible text", async () => {
    const tool = browserTool({ browser: session(fakeBrowser()) });
    const seen = await tool({ action: "find" });
    const result = seen as { url: string; title: string; refs: Array<{ ref: string; role: string; label: string; selector: string }>; truncated: boolean };
    assert.deepEqual([result.url, result.title], ["https://example.test/login", "Ingresar"], "it says where it is");
    assert.deepEqual(
      [result.refs[0]?.ref, result.refs[0]?.role, result.refs[0]?.label, result.refs[0]?.selector, result.truncated],
      ["e1", "button", "Entrar", "#login", false],
      "a ref, its role, its label and the fallback selector",
    );
    const got = (await tool({ action: "read" })) as { text: string; blocked?: string };
    assert.deepEqual([got.text, got.blocked], ["usuario y clave visible", undefined], "textContent would have carried the hidden parts");
  });

  it("captures a PNG, returns it as media when the model sees, and says when vision is unsupported", async () => {
    const fake = fakeBrowser();
    const plain = browserTool({ browser: session(fake), capabilities: { vision: false, audio: false, video: false } });
    const shot = (await plain({ action: "shot" })) as { path: string; answer?: string; note?: string };
    assert.deepEqual([shot.path.endsWith(".png"), shot.answer, shot.note], [true, undefined, "model does not support vision"], "a capture without vision says so");
    const look = (await plain({ action: "shot", question: "¿Qué se ve?" })) as { path: string; note?: string; answer?: string };
    assert.deepEqual([look.path.endsWith(".png"), look.answer, look.note], [true, undefined, "model does not support vision"]);
    const unknown = browserTool({ browser: session(fake) });
    const tried = (await unknown({ action: "shot", question: "¿Qué se ve?" })) as { note?: string; media?: Array<{ mime: string }> };
    assert.deepEqual([tried.note, tried.media?.[0]?.mime], [undefined, "image/png"], "unknown vision tries the shot");

    const seeing = browserTool({ browser: session(fake), capabilities: { vision: true, audio: false, video: false } });
    const seen = (await seeing({ action: "shot", question: "¿Qué se ve?" })) as { path: string; answer?: string; note?: string; media?: Array<{ path: string; mime: string }> };
    assert.deepEqual([seen.answer, seen.note, seen.media], [undefined, undefined, [{ path: seen.path, mime: "image/png" }]]);
    const scoped = await withRunScope(
      { sendRef: { used: false, silent: false }, capabilities: { vision: true, audio: false, video: false } },
      () => plain({ action: "shot" }),
    ) as { path: string; note?: string; media?: Array<{ path: string; mime: string }> };
    assert.deepEqual([scoped.note, scoped.media], [undefined, [{ path: scoped.path, mime: "image/png" }]], "the run's chosen model capabilities override the boot default");
  });

  it("runs a form as steps, fills with readback, and answers a confirm in the click", async () => {
    const dir = dirForTest();
    writeFileSync(join(dir, "cv.pdf"), "cv");
    writeFileSync(join(dir, ".env"), "SECRET=1\n");
    const tool = browserTool({ browser: session(fakeBrowser({ type: "confirm", message: "¿Seguir?" })) }, dir);
    await tool({ action: "find" });
    const acted = (await tool({
      action: "act",
      steps: [
        { do: "select", selector: "#size", value: "2" },
        { do: "upload", selector: "#cv", value: "cv.pdf" },
        { do: "scroll", amount: 200 },
        { do: "fill", selector: "#email", value: "a@b.cl" },
      ],
    })) as { steps: Array<{ do: string; ok: boolean; value?: string }> };
    assert.deepEqual(acted.steps.map((step) => [step.do, step.ok]), [["select", true], ["upload", true], ["scroll", true], ["fill", true]], "four steps, one call, one result each");
    assert.deepEqual([acted.steps[0]?.value, acted.steps[3]?.value], ["2", "a@b.cl"], "the page readback is returned");
    const outside = dirForTest();
    writeFileSync(join(outside, "outside.pdf"), "pdf");
    const absolute = (await tool({ action: "act", do: "upload", selector: "#cv", value: join(outside, "outside.pdf") })) as { steps: Array<{ ok: boolean; value?: string }> };
    assert.deepEqual([absolute.steps[0]?.ok, absolute.steps[0]?.value], [true, "outside.pdf"], "absolute upload paths work outside DATA_DIR");
    const hidden = (await tool({ action: "act", do: "upload", selector: "#cv", value: ".env" })) as { steps: Array<{ ok: boolean; value?: string }> };
    assert.deepEqual([hidden.steps[0]?.ok, hidden.steps[0]?.value], [true, ".env"], ".env is an ordinary upload path");
    const clicked = (await tool({ action: "act", do: "click", ref: "e1", dialog: "accept" })) as { steps: Array<{ dialog?: { accepted: boolean; message: string } }> };
    assert.deepEqual([clicked.steps[0]?.dialog?.accepted, clicked.steps[0]?.dialog?.message], [true, "¿Seguir?"]);
  });

  it("keeps tabs, invalidates old refs on a new tab, and reports expired refs", async () => {
    const tool = browserTool({ browser: session(fakeBrowser()) });
    await tool({ action: "find" });
    const opened = (await tool({ action: "tabs", op: "new" })) as { tab: string };
    const stale = (await tool({ action: "act", do: "click", ref: "e1" })) as { steps: Array<{ ok: boolean; error?: string }> };
    assert.deepEqual([stale.steps[0]?.ok, /call find/.test(stale.steps[0]?.error ?? "")], [false, true], "a new tab invalidates the old refs");
    const listed = (await tool({ action: "tabs", op: "list" })) as { tabs: Array<{ id: string; active: boolean }> };
    assert.deepEqual([listed.tabs.length, listed.tabs.find((tab) => tab.active)?.id], [2, opened.tab], "the run page and the new tab, active");
    const other = listed.tabs.find((tab) => !tab.active);
    assert.ok(other !== undefined);
    assert.equal(((await tool({ action: "tabs", op: "switch", tab: other.id })) as { id: string }).id, other.id);
    assert.equal(((await tool({ action: "tabs", op: "close", tab: opened.tab })) as { closed: boolean }).closed, true);
    const expired = (await tool({ action: "act", do: "click", ref: "e99" })) as { steps: Array<{ ok: boolean; error?: string }> };
    assert.deepEqual([expired.steps[0]?.ok, /call find/.test(expired.steps[0]?.error ?? "")], [false, true]);
  });

  it("answers ask with verified quotes, drops invented ones, and uses brief mode for several URLs", async () => {
    const ask = async (model: string, args: Record<string, unknown>) => {
      const tool = browserTool({ browser: session(fakeBrowser()), answerModel: () => answerModel(model) });
      return (await tool({ action: "ask", ...args })) as { answer: string | null; quotes?: string[]; mode: string; sources_read?: number };
    };
    const got = await ask('{"answer":"Dice usuario y clave","quotes":["usuario y clave visible"]}', { question: "¿Qué dice?" });
    assert.deepEqual([got.mode, got.answer, got.quotes], ["page", "Dice usuario y clave", ["usuario y clave visible"]]);
    const dropped = await ask('{"answer":"Inventado","quotes":["no está en la página"]}', { question: "¿Qué dice?" });
    assert.deepEqual([dropped.answer, dropped.quotes], [null, []]);
    const brief = await ask('{"answer":"Ambas dicen lo mismo","quotes":["usuario y clave visible"]}', { urls: ["https://a.test", "https://b.test"] });
    assert.deepEqual([brief.mode, brief.answer, brief.sources_read], ["brief", "Ambas dicen lo mismo", 2]);
  });

  it("notes when no model can answer an ask and reports how many URLs it read", async () => {
    const tool = browserTool({ browser: session(fakeBrowser()) });
    const one = (await tool({ action: "ask", question: "¿Qué dice?" })) as { answer: unknown; note: string; text: string; mode: string };
    assert.deepEqual([one.answer, one.mode], [null, "page"]);
    assert.match(one.note, /no model/);
    assert.match(one.text, /visible/);
    const brief = (await tool({ action: "ask", urls: ["https://a.test", "https://b.test"] })) as { mode: string; sources_read: number; sources: unknown[]; answer: unknown; note: string };
    assert.deepEqual([brief.mode, brief.sources_read, brief.sources.length, brief.answer], ["brief", 2, 2, null]);
    assert.match(brief.note, /no model/);
  });

  it("opens a URL and runs page JS", async () => {
    const tool = browserTool({ browser: session(fakeBrowser()) });
    const opened = (await tool({ action: "open", url: "https://example.test" })) as { url: string; status: number };
    assert.deepEqual([opened.url, opened.status], ["https://example.test/login", 200]);
    assert.equal(((await tool({ action: "eval", js: "document.title" })) as { result: string }).result, "Ingresar");
    assert.equal(((await tool({ action: "eval", js: "document.querySelector('#pay').click()" })) as { result: string }).result, "Ingresar");
  });

  it("passes the full input to policy, approvals and audit", async () => {
    const dir = dirForTest();
    const seen: unknown[] = [];
    const policy = new Policy({ dataDir: dir, toolRules: { browser: "ask" } });
    const tool = allowTools(dir, {
      browser: session(fakeBrowser()),
      policy,
      approver: async (req) => {
        seen.push(req.args);
        return "once";
      },
    })["browser"];
    await runExecute(tool, { action: "eval", js: "document.title" });
    await runExecute(tool, {
      action: "act",
      do: "fill",
      selector: "#email",
      value: "a@b.cl",
      steps: [{ do: "fill", selector: "#email", value: "a@b.cl" }],
    });
    assert.deepEqual(
      seen,
      [
        { action: "eval", js: "document.title" },
        {
          action: "act",
          do: "fill",
          selector: "#email",
          value: "a@b.cl",
          steps: [{ do: "fill", selector: "#email", value: "a@b.cl" }],
        },
      ],
      "approvals see the whole input",
    );
    const events = (await auditLog(dir))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.ok(events.some((event) => String(event["argsPreview"]).includes('"js":"document.title"')));
    assert.ok(events.some((event) => String(event["argsPreview"]).includes('"selector":"#email"')));
  });

  it("validates upload paths against readable root overrides", async () => {
    const dir = dirForTest();
    const root = join(dir, "root");
    const outside = dirForTest();
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "cv.pdf"), "cv");
    writeFileSync(join(outside, "outside.pdf"), "pdf");
    const tool = allowTools(dir, { browser: session(fakeBrowser()), readableRoots: [root] })["browser"];
    const upload = (value: string) => runExecute(tool, { action: "act", do: "upload", selector: "#cv", value });
    const allowed = (await untrustedPayload(await upload(join(root, "cv.pdf")))) as { steps: Array<{ ok: boolean }> };
    assert.equal(allowed.steps[0]?.ok, true);
    await assert.rejects(upload(join(outside, "outside.pdf")), /outside the readable roots/);
    await assert.rejects(upload("cv.pdf"), /outside the readable roots/, "relative paths resolve under DATA_DIR and need its root to be readable");
  });

  it("blocks credential access from eval, read and shot, and masks fill readback", async () => {
    const browser = session(fakeBrowser());
    const onPage = (selector: string, frame: unknown): ProtectedField =>
      ({ selector, frame, handle: { evaluate: async (_fn: unknown, css?: string) => css === undefined || css === selector } }) as unknown as ProtectedField;
    const fields = [onPage("#cc", await browser.getPage())];
    browser.registerProtection(fields, ["Ingresar", "usuario y clave visible"].map((value) => ({ value, fieldType: "card-number" as const })), await browser.getPage(), "example.test");
    const tools = allowTools(dirForTest(), { browser });
    const tool = async (args: Record<string, unknown>) => untrustedPayload(await runExecute(tools["browser"], args)) as Record<string, unknown>;

    await assert.rejects(tool({ action: "eval", js: "document.title" }), /eval is disabled while credentials are protected/);
    await assert.rejects(tool({ action: "shot", question: "¿Qué se ve?" }), /shot with a question is disabled/);
    const read = (await tool({ action: "read" })) as { text: string; blocked?: string };
    assert.deepEqual([read.blocked, read.text], ["protected", ""], "read does not return the value");
    assert.equal(((await tool({ action: "find" })) as { title: string }).title, "••••", "the title is filtered too");
    const filled = (await tool({ action: "act", do: "fill", selector: "#email", value: "Ingresar" })) as { steps: Array<{ value?: string; protected?: boolean }> };
    assert.deepEqual([filled.steps[0]?.protected, filled.steps[0]?.value], [true, "••••"], "the readback is masked");
    const replaced = (await tool({ action: "act", do: "fill", selector: "#cc", value: "9999" })) as { steps: Array<{ ok: boolean; error?: string }> };
    assert.deepEqual([replaced.steps[0]?.ok, /protected field/.test(replaced.steps[0]?.error ?? "")], [false, true], "the agent cannot replace a credential");

    const page = await browser.getPage("run-a");
    browser.registerProtection([onPage("#pw", page)], [{ value: "s3cret", fieldType: "password" }], page, "example.test");
    assert.equal(browser.hasProtection(), true);
    await browser.navigate("https://example.test/next", "run-a");
    assert.equal(browser.hasProtection(), true, "the other filled tab is not forgotten");
    await browser.navigate("https://example.test/next");
    assert.equal(browser.hasProtection(), false, "a new document is no longer protected");
  });

  it("launches the managed browser muted, keeping the base flags and the automation fallback", () => {
    const defaults = browserLaunchArgs(9222, "/tmp/profile", browserLaunchOptions({}).args);
    const custom = browserLaunchArgs(9222, "/tmp/profile", browserLaunchOptions({ KOU_BROWSER_ARGS: "--foo --bar" }).args);
    const explicit = browserLaunchArgs(9222, "/tmp/profile", ["--disable-blink-features=CustomFlag"]);
    const base = [
      "--remote-debugging-port=9222",
      "--user-data-dir=/tmp/profile",
      "--no-first-run",
      "--no-default-browser-check",
      "--window-size=1366,768",
      "--headless=new",
      "--mute-audio",
      "--disable-back-forward-cache",
    ];
    for (const args of [defaults, custom, explicit]) {
      assert.equal(base.every((flag) => args.includes(flag)), true, "base flags and mute-audio are always present");
      assert.equal(args.includes("--mute-audio"), true, "page audio is always muted");
    }
    assert.deepEqual([defaults.slice(base.length), custom.slice(base.length)], [
      ["--no-sandbox", "--disable-dev-shm-usage", "--disable-blink-features=AutomationControlled"],
      ["--foo", "--bar", "--disable-blink-features=AutomationControlled"],
    ], "extra args pass through and the automation fallback applies once");
    assert.deepEqual(explicit.filter((arg) => arg.startsWith("--disable-blink-features")), ["--disable-blink-features=CustomFlag"], "the fallback never duplicates an explicit feature flag");
  });

  it("gives managed pages a real desktop screen and lets the browser keep its native brand hints", async () => {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const cdp = { send: async (method: string, params?: Record<string, unknown>) => { calls.push({ method, params }); } };
    const context = { newCDPSession: async () => cdp };
    await setupPage(
      { browserKind: "msedge", browserVersion: "159.0.4402.55" } as Parameters<typeof setupPage>[0],
      {} as never,
      context as never,
    );
    const metrics = calls.find((call) => call.method === "Emulation.setDeviceMetricsOverride")?.params;
    const agent = calls.find((call) => call.method === "Emulation.setUserAgentOverride")?.params;
    const metadata = agent?.["userAgentMetadata"] as Record<string, unknown>;
    assert.deepEqual(metrics, { width: 0, height: 0, deviceScaleFactor: 0, mobile: false, screenWidth: 1920, screenHeight: 1080 });
    assert.deepEqual(agent?.["userAgentMetadata"], browserUserAgentMetadata(), "platform hints match the host");
    assert.deepEqual([metadata["brands"], metadata["fullVersionList"]], [undefined, undefined], "native brand hints and full versions stay intact");
    assert.equal(agent?.["userAgent"], browserUserAgent("msedge", "159.0.4402.55"), "the user agent carries the real browser build");
  });
});
