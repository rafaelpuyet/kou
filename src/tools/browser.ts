// Browser automation via Patchright: one `browser` tool backed by a persistent page
// launched lazily, or a CDP endpoint (persistent cookies, shared across subagents).
// Page content is untrusted data.
export {
  browserLaunchOptions,
  browserUserAgent,
  browserUserAgentMetadata,
  chromeUserAgent,
  resolveBrowserExecutable,
} from "./browser/launch.js";
export type {
  BrowserKind,
  BrowserLaunchOptions,
  ResolvedBrowser,
  UserAgentMetadata,
} from "./browser/launch.js";
export { DORMANT_PAGE_MS, IDLE_PAGE_MS } from "./browser/types.js";
export type { ActStep, ActStepResult, ActVerb, FindResult, FoundRef } from "./browser/types.js";
export { BrowserSession, browserRunKey } from "./browser/session.js";
export { createBrowserTool } from "./browser/tool.js";
