import type { Browser, Page } from "patchright";
import type { SearchOptions, SearchOutcome } from "./browser-search.js";
import { currentRunScope } from "../run-scope.js";
import type { BrowserLaunchOptions } from "./launch.js";
import * as actions from "./session-act.js";
import * as finder from "./session-find.js";
import * as lifecycle from "./session-lifecycle.js";
import * as pages from "./session-pages.js";
import * as protection from "./session-protection.js";
import * as reader from "./session-read.js";
import { createSessionContext, type SessionContext } from "./session-state.js";
import * as tabs from "./session-tabs.js";
import { MAIN_RUN, MAX_EXTRACT_CHARS, type ActStep, type ActStepResult, type FindResult } from "./types.js";

/** The tab key for the current run: the chat session id, else the agent id, else `main`. */
export function browserRunKey(agentId?: string): string {
  return currentRunScope()?.sessionId ?? agentId ?? MAIN_RUN;
}

export class BrowserSession {
  private readonly context: SessionContext;

  /** `connect` is the test seam: the flow is the same with a real browser or a double. */
  constructor(
    opts?: Partial<BrowserLaunchOptions>,
    deps: { connect?: () => Promise<Browser>; tabsPath?: string } = {},
  ) {
    this.context = createSessionContext(opts, deps);
  }

  /** Closes every tab untouched for `IDLE_PAGE_MS`, and returns how many went. */
  async sweep(): Promise<number> {
    return pages.sweep(this.context);
  }

  /** The live page, for the vault tool (detection + injection). */
  async getPage(key = MAIN_RUN): Promise<Page> {
    return lifecycle.getPage(this.context, key);
  }

  /** The current URL, for domain checks without reading page text. */
  async currentUrl(key = MAIN_RUN): Promise<string> {
    return lifecycle.currentUrl(this.context, key);
  }

  /** The open page's URL without starting a browser: empty when this run has none. */
  openUrl(key = MAIN_RUN): string {
    return lifecycle.openUrl(this.context, key);
  }

  /** Sites this run's page went through on its own, the open one included. */
  visited(key = MAIN_RUN): readonly string[] {
    const page = this.context.pages.get(this.context.active.get(key) ?? key)?.page;
    return (page && this.context.visited.get(page)) ?? [];
  }

  /** Masks the filled values in a text about this run's page, such as an error. */
  clean(text: string, key = MAIN_RUN): string {
    return protection.clean(this.context, this.context.pages.get(this.context.active.get(key) ?? key)?.page, text);
  }

  /** Called by the vault right before it types: from here on these values never cross the tool. */
  registerProtection(fields: protection.ProtectedField[], values: protection.FilledValue[], page: Page, site: string): void {
    protection.registerProtection(this.context, fields, values, page, site);
  }

  /** True when the agent ran code in this tab or in another open one that can reach into it. */
  ranCode(page: Page, sites: string[]): boolean {
    return protection.ranCode(this.context, page, sites);
  }

  /** True while a filled document is still open: code and vision questions are closed, not filtered. */
  hasProtection(): boolean {
    return protection.hasProtection(this.context);
  }

  /** Opens a tab, makes it active, and optionally navigates it. */
  async newTab(
    runKey = MAIN_RUN,
    url?: string,
  ): Promise<{ id: string; url: string; title: string }> {
    return tabs.createTab(this.context, runKey, url);
  }

  /** Every tab this run owns, with the active one marked. */
  async listTabs(
    runKey = MAIN_RUN,
  ): Promise<Array<{ id: string; url: string; title: string; active: boolean }>> {
    return tabs.listTabs(this.context, runKey);
  }

  async switchTab(runKey: string, id: string): Promise<{ id: string; url: string; title: string }> {
    return tabs.switchTab(this.context, runKey, id);
  }

  async closeTab(runKey: string, id: string): Promise<{ closed: boolean; active: string }> {
    return tabs.closeTab(this.context, runKey, id);
  }

  async navigate(
    url: string,
    key = MAIN_RUN,
  ): Promise<{ url: string; title: string; status: number | null }> {
    return tabs.navigate(this.context, url, key);
  }

  /** Opens a URL in this run's tab, or in a new one. */
  async open(
    url: string,
    newTab: boolean,
    key = MAIN_RUN,
  ): Promise<{ url: string; title: string; status: number | null; tab?: string }> {
    return tabs.open(this.context, url, newTab, key);
  }

  /** The last `find` becomes the set `act` can resolve. */
  async find(what = "", limit = 40, key = MAIN_RUN): Promise<FindResult> {
    return finder.find(this.context, what, limit, key);
  }

  /** Runs one or more interactions in order; each step reports what changed. */
  async act(
    steps: ActStep[],
    key = MAIN_RUN,
    onError: "stop" | "continue" = "stop",
  ): Promise<{
    url: string;
    title: string;
    steps: ActStepResult[];
  }> {
    return actions.act(this.context, steps, key, onError);
  }

  /** Visible text: `textContent` reads scripts, styles and hidden nodes as content. */
  async read(
    maxChars = MAX_EXTRACT_CHARS,
    key = MAIN_RUN,
  ): Promise<{ url: string; title: string; text: string; blocked?: "empty" | "protected"; error?: string }> {
    return reader.read(this.context, maxChars, key);
  }

  /** The engines are pages: the session navigates them and parses what they render. */
  async search(query: string, options: SearchOptions = {}, key = MAIN_RUN): Promise<SearchOutcome> {
    return reader.search(this.context, query, options, key);
  }

  async screenshot(fullPage = false, key = MAIN_RUN): Promise<{ buffer: Buffer; bytes: number }> {
    return reader.screenshot(this.context, fullPage, key);
  }

  /** Page JS escape hatch. The result never crosses if it carries a protected value. */
  async evaluate(
    js: string,
    key = MAIN_RUN,
  ): Promise<{ url: string; title: string; result: string; blocked?: "protected"; error?: string }> {
    return reader.evaluate(this.context, js, key);
  }

  async close(): Promise<void> {
    return lifecycle.close(this.context);
  }
}
