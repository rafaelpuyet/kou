import { log } from "../logger.js";
import { Gateway, readGatewayConfig, ServerShutdownInterrupt } from "../gateway/index.js";
import type { Channel, LoopContext } from "../gateway/index.js";
import { appendEvent, resolveSessionId } from "../session/index.js";
import type { Session, TranscriptMessage } from "../session/index.js";
import { createTurnCheckpointStore } from "../session/turn-checkpoints.js";
import type { AppBase } from "./app-bootstrap.js";
import type { TurnHandlers } from "./app-turns.js";

interface GatewayWiringDeps {
  base: AppBase;
  review: {
    afterTurn: (turn: TranscriptMessage[], ctx: LoopContext) => Promise<void>;
    addOutputTokens: (n: number, sessionId?: string) => void;
    forceReview: (ctx: LoopContext) => Promise<void>;
  };
  channels: Channel[];
  session: Session;
  handleTurn: TurnHandlers["handleTurn"];
  gatewayRef: { current?: Gateway };
  rawConfig: unknown;
}

export function createGatewayWiring({
  base,
  review,
  channels,
  session,
  handleTurn,
  gatewayRef,
  rawConfig,
}: GatewayWiringDeps) {
  const { dataDir } = base;
  const gateway = new Gateway({
    channels,
    session,
    trace: (kind, detail) => appendEvent(dataDir, kind, detail),
    metricsDir: dataDir,
    handle: handleTurn,
    afterTurn: review.afterTurn,
    addOutputTokens: review.addOutputTokens,
    forceReview: review.forceReview,
    resolveSession: (id) => resolveSessionId(dataDir, id),
    questionTimeoutMs: readGatewayConfig(rawConfig).questionTimeoutMs,
    turnStore: createTurnCheckpointStore(dataDir),
  });
  gatewayRef.current = gateway;
  return { gateway };
}

export type GatewayWiring = ReturnType<typeof createGatewayWiring>;

export function startChannels(gateway: Gateway, channels: Channel[]): void {
  for (const c of channels) {
    c.receive(async (incoming): Promise<void> => {
      try {
        await gateway.incoming(incoming);
      } catch (err: unknown) {
        if (err instanceof ServerShutdownInterrupt) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        if (!/interrupted/.test(msg)) log.error(`[${c.name}] loop error: ${msg}`);
      }
    });
    log.info(`[gateway] ${c.name} channel active`);
  }
}
