import type { ChildProcess } from "node:child_process";
import type { Browser, Page } from "patchright";
import { processEnv } from "../../env.js";
import { browserLaunchOptions, type BrowserKind, type BrowserLaunchOptions } from "./launch.js";
import type { ProtectedField } from "./session-protection.js";
import type { RefTarget } from "./types.js";

export interface PageEntry {
  page: Page;
  usedAt: number;
  seq: number;
}

export interface DormantTab {
  url: string;
  usedAt: number;
  seq: number;
}

export interface FilledSite {
  secrets: Set<string>;
  /** Tabs that were on the site; false once the agent sent the tab somewhere else. */
  tabs: WeakMap<Page, boolean>;
}

export interface SessionDeps {
  connect?: () => Promise<Browser>;
  tabsPath?: string;
}

export interface SessionContext {
  browser?: Browser;
  child?: ChildProcess;
  browserKind?: BrowserKind;
  browserVersion?: string;
  readonly opts: BrowserLaunchOptions;
  /** One page per run: every run shares the context (cookies, login) and owns its tab.
   * The timestamp makes eviction least-recently-used, so the tab that goes is an idle one. */
  readonly pages: Map<string, PageEntry>;
  /** Idle tabs closed to free memory; their URL reopens on next use. */
  readonly dormant: Map<string, DormantTab>;
  /** Each run has an active tab; its key is in `pages` or `dormant`. */
  readonly active: Map<string, string>;
  /** In-flight page opens by tab: parallel calls share one, and an idle browser is not shut
   * down underneath it. */
  readonly opening: Map<string, Promise<Page>>;
  /** In-flight browser start: a second process on the same profile would exit at once. */
  connecting?: Promise<void>;
  /** Refs from the last `find`, per run. A ref is never reused across finds. */
  readonly refs: Map<string, Map<string, RefTarget>>;
  /** Pages whose current document the vault filled, with the fields it used. */
  readonly protectedPages: Map<Page, ProtectedField[]>;
  /** Sites each tab went through on its own since the agent last opened an address in it. */
  readonly visited: WeakMap<Page, string[]>;
  /** Tabs where code of the agent ran. It, or a window it opened, can reach every later document there. */
  readonly scriptedPages: Set<Page>;
  /** Values that must never cross, on any page. */
  readonly protectedSecrets: Set<string>;
  /** Every value filled on each site: protected there and in the tabs that came from it. */
  readonly filledSites: Map<string, FilledSite>;
  tabSeq: number;
  /** Monotonic use counter: ordering by it never ties, the clock does. */
  seq: number;
  hasOpened: boolean;
  sweeper?: ReturnType<typeof setInterval>;
  /** Tabs restored from the previous run; cleared on close so a reuse restores again. */
  restorePromise?: Promise<void>;
  /** While closing or restoring, tab events must not overwrite the saved snapshot. */
  persistMuted: boolean;
  readonly deps: SessionDeps;
}

export function createSessionContext(
  opts: Partial<BrowserLaunchOptions> | undefined,
  deps: SessionDeps,
): SessionContext {
  const defaults = browserLaunchOptions();
  const profileEnv = (processEnv()["KOU_BROWSER_PROFILE_DIR"] ?? "").trim();
  const resolvedOpts: BrowserLaunchOptions = {
    ...defaults,
    ...opts,
    ...(profileEnv !== "" ? { profileDir: profileEnv } : {}),
  };
  return {
    opts: resolvedOpts,
    pages: new Map(),
    dormant: new Map(),
    active: new Map(),
    opening: new Map(),
    refs: new Map(),
    protectedPages: new Map(),
    visited: new WeakMap(),
    scriptedPages: new Set(),
    protectedSecrets: new Set(),
    filledSites: new Map(),
    tabSeq: 0,
    seq: 0,
    hasOpened: false,
    persistMuted: false,
    deps,
  };
}
