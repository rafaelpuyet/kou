import { loadMemorySnapshot } from "./memory/loader.js";
import { log } from "./logger.js";
import { readRawConfigSync } from "./app/config.js";
import { createReview } from "./app/review.js";
import { Session, defaultSessionId } from "./session/index.js";
import { PushChannel, readGatewayConfig, systemChannelOf } from "./gateway/index.js";
import type { Channel, Gateway } from "./gateway/index.js";
import { markUpdateHealthy } from "./update/server-install.js";
import { PRODUCT_VERSION } from "./version.js";
import type { ToolRegistry } from "./tools/registry.js";
import type { RoutineExecuteFn } from "./routine/tool.js";
import type { RoutineJobRecord } from "./routine/store.js";
import type { RoutineRegistry } from "./routine/registry.js";
import { bootstrapApp } from "./app/app-bootstrap.js";
import { createMemorySubsystem } from "./app/app-memory.js";
import { createModelsSubsystem } from "./app/models/app-models.js";
import { createVoiceSubsystem } from "./app/app-voice.js";
import { createJournal } from "./app/app-journal.js";
import { registerTools } from "./app/app-tools.js";
import { startCurator } from "./app/app-curator.js";
import { createMcpWiring } from "./app/app-mcp.js";
import { createSubagentWiring } from "./app/app-goal-review.js";
import { createLiveSettings } from "./app/settings/app-live-settings.js";
import { createUpdateWiring } from "./app/app-update.js";
import { createAppChannels } from "./app/app-channels.js";
import { createTurnHandlers } from "./app/app-turns.js";
import { createGatewayWiring, startChannels } from "./app/app-gateway.js";
import { setupPushRuntime } from "./app/app-push-runtime.js";
import { startSubagentRuntime } from "./app/app-subagents.js";
import { startRoutine } from "./app/routine/app-routine-wiring.js";
import { createStopHandler } from "./app/app-lifecycle.js";
import { startTrash } from "./trash/deleted-chats.js";

interface App {
  registry: ToolRegistry;
  routine: RoutineRegistry;
  getModel(): string;
  stop(): Promise<void>;
}

interface ComposeOptions {
  /** Test/bench seam (never passed by the daemon): replaces the configured
   * channels with these. A caller that supplies its own channels bypasses the
   * allowlist, so a turn can never reach a real channel. */
  channels?: Channel[];
  /** Test/bench seam (never passed by the daemon): called once the app is fully
   * wired, so a harness can drive a turn and then stop it. */
  onReady?: (runtime: { gateway: Gateway; channels: Channel[]; session: Session }) => void;
  /** Test/bench seam: root for routine scripts when the harness stages a data copy. */
  workdirRoot?: string;
}

export async function composeApp(opts: ComposeOptions = {}): Promise<App> {
  const base = await bootstrapApp();
  const { config, dataDir, telemetry } = base;
  const memory = createMemorySubsystem(base);
  const models = createModelsSubsystem(base);
  const voice = createVoiceSubsystem(base);
  memory.provision();
  await models.initialize();
  const journal = createJournal({ base, models });

  const rawConfig = readRawConfigSync();
  const channelNames = readGatewayConfig(rawConfig).channels;
  const systemChannel = systemChannelOf(
    opts.channels !== undefined ? opts.channels.map((c) => c.name) : channelNames,
  );

  // Holder so the `routine` tool's `run` action calls the real executor, which is built
  // later (it needs the routine worker toolset).
  const routineExecRef: { fn?: RoutineExecuteFn } = {};
  // Holder so a mutation from the chat reaches the scheduler that is already
  // ticking: the registry is built later, but a chat turn only runs after that.
  const routineSyncRef: { registry?: RoutineRegistry; fn?: (records: RoutineJobRecord[]) => void } =
    {};
  let pushChannel: PushChannel | undefined;
  let approvalChannels: Channel[] = [];
  const gatewayRef: { current?: Gateway } = {};

  const tools = await registerTools({
    base,
    models,
    voice,
    memory,
    opts,
    channelNames,
    routineExecRef,
    routineSyncRef,
    getPushChannel: () => pushChannel,
  });

  const curator = startCurator(rawConfig, tools.skillsDirs);
  const mcp = createMcpWiring({
    dataDir,
    rawConfig,
    mcp: tools.mcp,
    mcpCatalog: tools.mcpCatalog,
  });
  const wiring = createSubagentWiring({
    base,
    models,
    tools,
    getApprovalChannels: () => approvalChannels,
    getPushChannel: () => pushChannel,
  });

  // Root session record: the gateway passes the conversation id on recordTurn;
  // this instance is only the API surface the gateway and stop() hold.
  const session = new Session({ dataDir, agentId: defaultSessionId(dataDir) });
  await session.initCursor();

  const mem0 = await loadMemorySnapshot(dataDir, base.memoryOpts, undefined, base.memoryLimits);
  const startModel = models.resolveModel();
  if (startModel.modelError !== undefined) {
    log.warn(`[kou] ${startModel.modelError}. Configure a model profile in Settings.`);
  }
  log.info(
    `[memory] SOUL ${mem0.soul.chars} chars${mem0.soul.created ? " (created)" : ""} | ` +
      `USER ${mem0.user.chars} chars${mem0.user.created ? " (created)" : ""} | ` +
      `MEMORY ${mem0.memory.chars} chars${mem0.memory.created ? " (created)" : ""}`,
  );

  const live = createLiveSettings({ base, models, voice, memory });

  // The update applier needs the gateway (to wait for active turns) and the graceful stop
  // (defined below); both are reached through these refs so the service can be built now.
  let gatewayBusy: () => boolean = () => false;
  let gracefulExit: ((code: number) => void) | undefined;
  const updateService = createUpdateWiring({
    dataDir,
    isGatewayBusy: () => gatewayBusy(),
    getGracefulExit: () => gracefulExit,
  });

  let routine: RoutineRegistry;
  const channelWiring = createAppChannels({
    base,
    models,
    voice,
    memory,
    tools,
    live,
    updateService,
    mcp,
    rawConfig,
    routineSyncRef,
    getRoutine: () => routine,
    gatewayRef,
    channelNames,
    ...(opts.channels !== undefined ? { optsChannels: opts.channels } : {}),
  });
  const { channels } = channelWiring;
  approvalChannels = channels;

  const { handleTurn } = createTurnHandlers({
    base,
    models,
    journal,
    tools,
    systemChannel,
    gatewayRef,
    subagentHandleTurnRef: wiring.subagentHandleTurnRef,
  });

  const review = createReview({
    config,
    dataDir,
    policy: base.policy,
    skillsDirs: tools.skillsDirs,
    memoryLimits: base.memoryLimits,
    memoryEmbedder: memory.memoryEmbedder,
    memoryReranker: memory.memoryReranker,
    systemChannel,
    rawConfig,
    resolveModel: models.resolveModel,
    createProviderFor: models.createProviderFor,
    runCurator: curator.runCurator,
  });

  const { gateway } = createGatewayWiring({
    base,
    review,
    channels,
    session,
    handleTurn,
    gatewayRef,
    rawConfig,
  });
  gatewayBusy = () => gateway.isBusy();
  pushChannel = channels.find((c): c is PushChannel => c instanceof PushChannel);
  const profileName = (id: string) => models.modelProfiles[id]?.name ?? id;
  models.health.notify = async (id, sessionId, reason) => {
    return await pushChannel?.send({
      channel: "push", user: "owner", sessionId: sessionId || defaultSessionId(dataDir), notice: true,
      noticeCode: "model.unavailable", noticeParams: { profile: profileName(id), ...(reason !== undefined ? { reason } : {}) },
      text: "The model profile is unavailable.",
    }) === "queued";
  };
  models.health.routineError = (sessionId, job, attempt, profile, reason) => {
    pushChannel?.routineFailure(sessionId, job, attempt, { profile: profileName(profile), reason });
  };
  setupPushRuntime({
    base,
    voice,
    tools,
    gateway,
    session,
    systemChannel,
    pushChannel,
  });

  // Recovery can deliver notices, write files or run a scheduled job before a client connects.
  // Commit the composed gateway and its schema before any of those effects.
  markUpdateHealthy(dataDir, PRODUCT_VERSION);
  await startTrash(dataDir);
  review.resumePending();
  const subagents = await startSubagentRuntime({
    base,
    wiring,
    gateway,
    systemChannel,
  });

  routine = await startRoutine({
    base,
    models,
    memory,
    journal,
    tools,
    wiring,
    channels,
    gateway,
    handleTurn,
    pushChannel,
    routineExecRef,
    routineSyncRef,
    ...(opts.workdirRoot !== undefined ? { workdirRoot: opts.workdirRoot } : {}),
  });

  // Turns cut by a previous shutdown or crash continue from their checkpoint. Non-blocking:
  // each resumed turn runs like any other and reports its own failure.
  startChannels(gateway, channels);
  models.health.start();
  gateway.resumeActiveTurns();
  subagents.resumeInFlight();

  const stop = createStopHandler({
    health: models.health,
    base,
    routine,
    mcp,
    curator,
    subagents,
    gateway,
    channels,
    tools,
    review,
    journal,
  });

  gracefulExit = (code: number) => {
    void stop().finally(() => process.exit(code));
  };

  telemetry.start();

  opts.onReady?.({ gateway, channels, session });

  return {
    registry: tools.registry,
    routine,
    getModel: () => models.resolveModel().model,
    stop,
  };
}
