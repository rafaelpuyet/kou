import { setupRoutine } from "./routine.js";
import { defaultSessionId } from "../../session/index.js";
import { systemChannelOf } from "../../gateway/index.js";
import type { Channel, Gateway, PushChannel } from "../../gateway/index.js";
import type { RoutineExecuteFn } from "../../routine/tool.js";
import type { RoutineJobRecord } from "../../routine/store.js";
import type { RoutineRegistry } from "../../routine/registry.js";
import type { AppBase } from "../app-bootstrap.js";
import type { ModelsSubsystem } from "../models/app-models.js";
import type { MemorySubsystem } from "../app-memory.js";
import type { Journal } from "../app-journal.js";
import type { Tools } from "../app-tools.js";
import type { SubagentWiring } from "../app-goal-review.js";
import type { TurnHandlers } from "../app-turns.js";

interface RoutineWiringDeps {
  base: AppBase;
  models: ModelsSubsystem;
  memory: MemorySubsystem;
  journal: Journal;
  tools: Tools;
  wiring: SubagentWiring;
  channels: Channel[];
  gateway: Gateway;
  handleTurn: TurnHandlers["handleTurn"];
  pushChannel: PushChannel | undefined;
  routineExecRef: { fn?: RoutineExecuteFn };
  routineSyncRef: { registry?: RoutineRegistry; fn?: (records: RoutineJobRecord[]) => void };
  workdirRoot?: string;
}

export function startRoutine({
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
  workdirRoot,
}: RoutineWiringDeps): ReturnType<typeof setupRoutine> {
  const { dataDir, policy, memoryLimits, sharedMemoryDir } = base;
  const answerModel = models.answerModel;
  // Routine: active jobs → fresh session + delivery to the session and the person's channel.
  return setupRoutine({
    dataDir,
    policy,
    processes: tools.processes,
    browser: tools.browser,
    browserHandoff: tools.browserHandoff,
    computer: tools.computer,
    memoryLimits,
    memoryEmbedder: memory.memoryEmbedder,
    memoryReranker: memory.memoryReranker,
    skillsDirs: tools.skillsDirs,
    routineExecRef,
    routineSyncRef,
    mcpCatalog: tools.mcpCatalog,
    forkFn: wiring.forkFn,
    createProviderFor: models.createProviderFor,
    capabilities: models.capabilities,
    ...(answerModel !== null ? { answerModel } : {}),
    health: models.health,
    getModel: () => models.resolveModel().model,
    resolveModel: (profile?: string) => models.modelForProfile(profile),
    profileNames: models.profileNames,
    resolveProfileId: models.resolveProfileId,
    getModelError: (profile?: string) => models.modelForProfile(profile).modelError,
    enqueueJournal: journal.enqueueJournal,
    afterRun: (sessionId) => {
      const target = sessionId ?? defaultSessionId(dataDir);
      gateway.compactAfterTurn(target, (signal) => handleTurn.compactAfterNotice(target, signal));
    },
    channels,
    gateway,
    systemChannel: systemChannelOf(channels.map((channel) => channel.name)),
    ...(pushChannel === undefined
      ? {}
      : {
          startCall: pushChannel.ring.bind(pushChannel),
        }),
    memoryDir: sharedMemoryDir,
    ...(workdirRoot !== undefined ? { workdirRoot } : {}),
  });
}
