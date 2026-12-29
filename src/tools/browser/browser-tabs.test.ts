// Tabs survive a restart of the daemon: URLs, order and the active tab per run come
// back; forms and page JS state do not.
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { allowTools, runExecute, withEnv } from "../../testing/toolkit.js";
import { searchUrl } from "./browser-search.js";
import { parseMarket, searchMarket, systemMarket } from "./market.js";
import { BrowserSession, DORMANT_PAGE_MS, IDLE_PAGE_MS } from "./browser.js";
import { tmpDir } from "../../testing/tmp.js";

interface FakePage {
  closed: boolean;
  current: string;
  body: string;
  redirect: (url: string) => void;
  isClosed: () => boolean;
  close: () => Promise<void>;
  setDefaultTimeout: () => void;
  url: () => string;
  title: () => Promise<string>;
  goto: (url: string) => Promise<{ status: () => number }>;
  evaluate: () => Promise<unknown>;
  on: (event: string, handler: (frame: unknown) => void) => void;
  off: () => void;
}

function fakeBrowser(): { browser: unknown; created: FakePage[]; closes: () => number } {
  const created: FakePage[] = [];
  let closes = 0;
  const context: Record<string, unknown> = {
    pages: () => created.filter((page) => !page.closed),
    newPage: async (): Promise<FakePage> => {
      let navigated: ((frame: unknown) => void) | undefined;
      const page: FakePage & Record<string, unknown> = {
        closed: false,
        current: "about:blank",
        body: "",
        redirect: (url) => { page.current = url; navigated?.(page); },
        frames: () => [page],
        mainFrame: () => page,
        waitForLoadState: async () => undefined,
        goBack: async () => undefined,
        addStyleTag: async () => undefined,
        $: async () => null,
        innerText: async () => page.body,
        isClosed: () => page.closed,
        close: async () => { page.closed = true; },
        setDefaultTimeout: () => undefined,
        url: () => page.current,
        title: async () => page.current,
        goto: async (url) => { page.current = url; return { status: () => 200 }; },
        evaluate: async () => true,
        on: (event, handler) => { if (event === "framenavigated") navigated = handler; },
        off: () => undefined,
      };
      created.push(page);
      return page;
    },
  };
  const browser = {
    contexts: () => [context],
    isConnected: () => true,
    close: async () => { closes += 1; },
  };
  return { browser, created, closes: () => closes };
}

const openSession = (tabsPath: string, fake = fakeBrowser()) => ({
  session: new BrowserSession({}, { connect: async () => fake.browser as never, tabsPath }),
  fake,
});
const dirForTest = (): string => tmpDir("kou-tabs-");

describe("browser tab persistence", () => {
  it("reopens tabs in order with the same active tab after a restart and keeps the snapshot on clean close", async () => {
    const tabsPath = join(dirForTest(), "browser-tabs.json");
    const first = openSession(tabsPath);
    await first.session.open("https://a.test/", false, "run-a");
    await first.session.newTab("run-a", "https://b.test/");
    await first.session.open("https://c.test/", false, "run-b");
    await first.session.close();
    assert.ok(existsSync(tabsPath), "close keeps the snapshot for the next start");
    const second = openSession(tabsPath);
    const page = await second.session.getPage("run-a");
    assert.deepEqual(second.fake.created.map((entry) => entry.current), ["https://a.test/", "https://b.test/", "https://c.test/"], "same URLs in the same order");
    assert.equal(page, second.fake.created[1], "the active tab of run-a comes back active");
    assert.deepEqual((await second.session.listTabs("run-a")).map((tab) => [tab.id, tab.active]), [["run-a", false], ["run-a::1", true]]);
    assert.equal(await second.session.currentUrl("run-b"), "https://c.test/");
  });

  it("persists closing a tab and closes Chromium's own pages on restore", async () => {
    const tabsPath = join(dirForTest(), "browser-tabs.json");
    const first = openSession(tabsPath);
    await first.session.newTab("run-a", "https://one.test/");
    await first.session.newTab("run-a", "https://two.test/");
    assert.equal((await first.session.closeTab("run-a", "run-a::1")).closed, true);

    const fake = fakeBrowser();
    // Chromium opened a page of its own before we connected.
    const stray = await (fake.browser as { contexts: () => Array<{ newPage: () => Promise<FakePage> }> }).contexts()[0].newPage();
    const second = openSession(tabsPath, fake);
    await second.session.getPage("run-a");
    assert.equal(stray.closed, true, "the stray page is closed");
    assert.deepEqual((await second.session.listTabs("run-a")).map((tab) => [tab.id, tab.active]), [["run-a::2", true]], "the closed tab stays closed and the remaining one is active");
  });

  it("drops tabs idle for more than the sweep window, including those that expired while open", async () => {
    mock.timers.enable({ apis: ["Date"] });
    try {
      const tabsPath = join(dirForTest(), "browser-tabs.json");
      const now = Date.now();
      writeFileSync(tabsPath, JSON.stringify({
        version: 1, seq: 2, tabSeq: 0, active: {},
        tabs: [
          { key: "old", runKey: "old", url: "https://old.test/", usedAt: now - IDLE_PAGE_MS - 1, seq: 1 },
          { key: "fresh", runKey: "fresh", url: "https://fresh.test/", usedAt: now, seq: 2 },
        ],
      }));
      const second = openSession(tabsPath);
      await second.session.getPage("fresh");
      assert.deepEqual(second.fake.created.map((entry) => entry.current), ["https://fresh.test/"], "only the fresh tab is reopened");

      mock.timers.tick(IDLE_PAGE_MS + 60_000);
      const third = openSession(tabsPath);
      await third.session.open("https://b.test/", false, "run-a");
      assert.deepEqual(third.fake.created.map((entry) => entry.current), ["https://b.test/"], "the stale tab is not reopened");
    } finally {
      mock.timers.reset();
    }
  });

  it("sleeps idle tabs with their URL, closes the idle browser and reopens on demand", async () => {
    mock.timers.enable({ apis: ["Date"] });
    try {
      const tabsPath = join(dirForTest(), "browser-tabs.json");
      const fake = fakeBrowser();
      let connects = 0;
      const session = new BrowserSession(
        {},
        { connect: async () => { connects += 1; return fake.browser as never; }, tabsPath },
      );
      await session.open("https://a.test/", false, "run-a");
      await session.newTab("run-a", "https://b.test/");
      await session.open("https://c.test/", false, "run-b");

      mock.timers.tick(IDLE_PAGE_MS + 1);
      assert.equal(await session.sweep(), 3);
      assert.equal(fake.closes(), 1, "the managed browser closes when no live tab remains");
      assert.ok(fake.created.every((page) => page.closed));
      const saved = JSON.parse(readFileSync(tabsPath, "utf-8")) as { tabs: Array<{ url: string; dormant?: boolean }> };
      assert.deepEqual(saved.tabs.map((tab) => [tab.url, tab.dormant === true]), [
        ["https://a.test/", true],
        ["https://b.test/", true],
        ["https://c.test/", true],
      ]);

      const page = await session.getPage("run-a");
      assert.equal(connects, 2, "the browser relaunches only when used again");
      assert.equal(await page.url(), "https://b.test/", "the active tab of the run reopens at its URL");
      assert.equal(await session.currentUrl("run-b"), "https://c.test/", "another dormant run reopens on demand");
    } finally {
      mock.timers.reset();
    }
  });

  it("forgets dormant URLs past their window and closes the browser when the last tab closes", async () => {
    mock.timers.enable({ apis: ["Date"] });
    try {
      const tabsPath = join(dirForTest(), "browser-tabs.json");
      const now = Date.now();
      writeFileSync(tabsPath, JSON.stringify({
        version: 1, seq: 1, tabSeq: 0, active: { old: "old" },
        tabs: [{ key: "old", runKey: "old", url: "https://old.test/", usedAt: now - DORMANT_PAGE_MS - 1, seq: 1, dormant: true }],
      }));
      const stale = openSession(tabsPath);
      const blank = await stale.session.getPage("old");
      assert.equal(await blank.url(), "about:blank", "an expired dormant URL is not reopened");

      const onlyPath = join(dirForTest(), "browser-tabs.json");
      const only = openSession(onlyPath);
      await only.session.open("https://only.test/", false, "run-x");
      assert.equal((await only.session.closeTab("run-x", "run-x")).closed, true);
      assert.equal(only.fake.closes(), 1, "closing the last tab closes the browser");
    } finally {
      mock.timers.reset();
    }
  });

  it("ignores a corrupt snapshot and never persists tabs for an external CDP browser", async () => {
    const tabsPath = join(dirForTest(), "browser-tabs.json");
    writeFileSync(tabsPath, "{not json");
    const recovered = openSession(tabsPath);
    await recovered.session.open("https://a.test/", false, "run-a");
    assert.equal(await recovered.session.currentUrl("run-a"), "https://a.test/");
    const saved = JSON.parse(readFileSync(tabsPath, "utf-8")) as { tabs: Array<{ url: string }> };
    assert.deepEqual(saved.tabs.map((tab) => tab.url), ["https://a.test/"], "the corrupt file is replaced");

    const externalPath = join(dirForTest(), "browser-tabs.json");
    const external = new BrowserSession(
      { cdpEndpoint: "http://127.0.0.1:9222" },
      { connect: async () => fakeBrowser().browser as never, tabsPath: externalPath },
    );
    await external.open("https://a.test/", false, "run-a");
    await external.close();
    assert.equal(existsSync(externalPath), false, "external browsers are not ours to reopen");
  });

  it("starts one browser for parallel calls and reads the page each call asked for", async () => {
    const fake = fakeBrowser();
    let connects = 0;
    const session = new BrowserSession({}, { connect: async () => { connects += 1; await new Promise((r) => setTimeout(r, 10)); return fake.browser as never; } });
    const pages = await Promise.all([session.getPage("run-a"), session.getPage("run-a"), session.getPage("run-b")]);
    assert.deepEqual([connects, pages[0] === pages[1], fake.created.length], [1, true, 2]);
    session.read = async (_max, key) => ({ url: await session.currentUrl(key), title: "", text: "" }) as never;
    const browser = allowTools(dirForTest(), { browser: session })["browser"];
    const urls = ["https://a.test/", "https://b.test/", "https://c.test/"];
    const read = await Promise.all(urls.map((url) => runExecute(browser, { action: "read", url }))) as Array<{ url: string }>;
    assert.deepEqual(read.map((page) => page.url), urls);
  });

  it("protects every filled value on its site and through redirects, and only numbers and passwords elsewhere", async () => {
    const { session, fake } = openSession(join(dirForTest(), "browser-tabs.json"));
    await session.open("https://shop.example.com/pay", false, "run-a");
    const tab = fake.created[0]!;
    session.registerProtection([], [
      { value: "4111111112111111", fieldType: "card-number" }, { value: "12/27", fieldType: "card-expiry" }, { value: "987", fieldType: "card-cvv" },
      { value: "12.345.678-5", fieldType: "identifier" }, { value: "me@example.com", fieldType: "identifier" }, { value: "hunter2", fieldType: "password" },
    ], tab as never, "example.com");
    const read = async (page: FakePage, run: string, body: string): Promise<boolean> => {
      page.body = body;
      const seen = await session.read(1_000, run);
      return seen.blocked === "protected" || seen.text.includes("••••");
    };
    const scoped = ["code 987", "until 12/27", "me@example.com"];
    const always = ["4111 1111 1211 1111", "4111111112111111", "account 123456785", "hunter2"];
    const all = (page: FakePage, run: string, texts: string[]) => texts.reduce<Promise<boolean[]>>(async (done, text) => [...await done, await read(page, run, text)], Promise.resolve([]));
    const yes = (texts: string[]) => texts.map(() => true);
    const no = (texts: string[]) => texts.map(() => false);

    tab.redirect("https://example.com/confirmation");
    tab.body = "Total $1987, me@example.com";
    assert.equal((await session.read(1_000, "run-a")).text, "Total $1987, ••••", "the rest of the page stays readable");
    tab.body = "12 345 678 - 5";
    assert.equal((await session.read(1_000, "run-a")).blocked, "protected", "a value the page wrote its own way");
    assert.deepEqual(await all(tab, "run-a", [...scoped, ...always]), yes([...scoped, ...always]), "confirmation on the same site");
    tab.redirect("https://bank.example.net/receipt");
    assert.deepEqual(await all(tab, "run-a", scoped), yes(scoped), "a redirect to another site stays covered");
    await session.open("https://bank.example.net/receipt?again", false, "run-a");
    assert.deepEqual(await all(tab, "run-a", scoped), yes(scoped), "reloading the receipt stays covered");

    await session.open("https://news.example.org/", false, "run-b");
    const other = fake.created[1]!;
    assert.deepEqual(await all(other, "run-b", scoped), no(scoped), "unrelated pages read normally");
    assert.deepEqual(await all(other, "run-b", always), yes(always));
    other.current = "https://news.example.org/?card=4111111112111111";
    assert.equal(await session.currentUrl("run-b").then(async () => (await session.read(10, "run-b")).url), "https://news.example.org/?card=••••", "a short value never splits a card number");
    other.redirect("https://www.example.com/orders");
    assert.deepEqual(await all(other, "run-b", scoped), yes(scoped), "another tab on the filled site");

    await session.open("https://news.example.org/", false, "run-a");
    assert.deepEqual(await all(tab, "run-a", scoped), no(scoped), "the agent took the tab elsewhere");
    await session.act([{ do: "back" }], "run-a");
    assert.deepEqual(await all(tab, "run-a", scoped), yes(scoped), "going back covers it again");
  });

  it("searches in the person's own market, or in none when the system names no country", async () => {
    const zone = (timeZone: string, locale = "en-US") => ({ timeZone, locale });
    const market = (system: { locale: string; timeZone: string }, env: NodeJS.ProcessEnv = { LANG: "x" }) => systemMarket(system, env, "linux");
    assert.deepEqual(market(zone("UTC", "pt-BR")), { language: "pt", region: "br" });
    assert.deepEqual(market(zone("America/Santiago", "es-ES")), { language: "es", region: "cl" }, "where the person is, not the variant of their language");
    assert.deepEqual(market(zone("America/Bogota", "en")), { language: "en", region: "co" });
    assert.deepEqual(market(zone("Europe/Berlin"), { LANG: "C.UTF-8" }), { language: "de", region: "de" });
    assert.deepEqual(market(zone("America/Bogota"), {}), { language: "es", region: "co" });
    assert.deepEqual(market(zone("UTC"), {}), {});
    assert.deepEqual([parseMarket("cl-CL"), parseMarket("ca-fr"), parseMarket("")], [{ region: "cl", language: "es" }, { region: "ca", language: "fr" }, undefined]);
    assert.deepEqual((["google", "duckduckgo", "bing"] as const).map((engine) => searchUrl(engine, "a b", {})), [
      "https://www.google.com/search?q=a+b&pws=0&num=20", "https://duckduckgo.com/?q=a+b", "https://www.bing.com/search?q=a+b",
    ]);
    assert.match(searchUrl("duckduckgo", "x", { language: "en", region: "gb" }), /kl=uk-en/);
    await withEnv({ KOU_SEARCH_MARKET: "ca-fr" }, async () => assert.deepEqual(searchMarket(), { region: "ca", language: "fr" }));
  });

  it("does not wipe the snapshot when closing a session that never opened the browser", async () => {
    const tabsPath = join(dirForTest(), "browser-tabs.json");
    const first = openSession(tabsPath);
    await first.session.open("https://a.test/", false, "run-a");
    await openSession(tabsPath).session.close();
    const third = openSession(tabsPath);
    assert.equal(await third.session.currentUrl("run-a"), "https://a.test/");
  });
});
