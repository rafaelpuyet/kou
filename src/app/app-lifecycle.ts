import type { Channel, Gateway } from "../gateway/index.js";
import type { AppBase } from "./app-bootstrap.js";
import type { Tools } from "./app-tools.js";
import type { Journal } from "./app-journal.js";
import type { CuratorWiring } from "./app-curator.js";
import type { McpWiring } from "./app-mcp.js";
import type { SubagentStartup } from "./app-subagents.js";

interface StopDeps {
  health?: { stop(): void };
  base: AppBase;
  routine: { stop(): void; drain(): Promise<void> };
  mcp: McpWiring;
  curator: CuratorWiring;
  subagents: SubagentStartup;
  gateway: Gateway;
  channels: Channel[];
  tools: Tools;
  review: { queue: { drain: () => Promise<void> } };
  journal: Journal;
}

export function createStopHandler({
  base,
  health,
  routine,
  mcp,
  curator,
  subagents,
  gateway,
  channels,
  tools,
  review,
  journal,
}: StopDeps): () => Promise<void> {
  let stopping: Promise<void> | undefined;
  const shutdown = async (): Promise<void> => {
    base.telemetry.stop();
    health?.stop();
    routine.stop();
    mcp.stop();
    subagents.abort();
    // Results recorded during shutdown stay pending until the next start.
    gateway.close();

    // Close channels before aborting the turn so the phone can retain its pending approvals.
    const closing = Promise.allSettled(channels.map(async c => c.stop?.()));
    gateway.abortInProgress();
    curator.stop();
    try {
      await Promise.allSettled([closing, gateway.drain(), routine.drain()]);
      await subagents.drain();
      await review.queue.drain();
      await journal.drain();
    } finally {
      try {
        await Promise.allSettled([tools.processes.shutdown(), tools.browser.close(), tools.mcp.close()]);
      } finally {
        base.releaseInstanceLock();
      }
    }
  };
  return () => stopping ??= shutdown();
}
