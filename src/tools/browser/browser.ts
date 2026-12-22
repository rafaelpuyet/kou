// Browser automation via Patchright: one `browser` tool backed by a persistent page
// launched lazily, or a CDP endpoint (persistent cookies, shared across subagents).
// Page content is untrusted data.
export {
  browserLaunchOptions,
  browserUserAgent,
  browserUserAgentMetadata,
  chromeUserAgent,
  resolveBrowserExecutable,
} from "./launch.js";
export type {
  BrowserKind,
  BrowserLaunchOptions,
  ResolvedBrowser,
  UserAgentMetadata,
} from "./launch.js";
export { DORMANT_PAGE_MS, IDLE_PAGE_MS } from "./types.js";
export type { ActStep, ActStepResult, ActVerb, FindResult, FoundRef } from "./types.js";
export { BrowserSession, browserRunKey } from "./session.js";
export { createBrowserTool } from "./tool.js";
