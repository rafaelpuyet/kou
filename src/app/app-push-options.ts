import { appDesigner } from "./app-designer.js";
import type { Gateway, PushOptions } from "../gateway/index.js";
import { activeSubagents } from "../subagents/delegate-task.js";
import { transcribeAudio } from "../voice/transcribe.js";
import { createVoiceHandlers } from "../voice/voice-api.js";
import { summarizeUsage } from "../usage/ledger.js";
import { getSession, listSessions, resolveSessionId } from "../session/index.js";
import { activeTurnIds } from "../session/turn-checkpoints.js";
import {
  listMcpServers,
  removeMcpServer,
  setMcpServerAccess,
  upsertMcpServer,
} from "../mcp/manifest.js";
import { loadRoutineJobs, setRoutineProfile } from "../routine/store.js";
import type { RoutineJobRecord } from "../routine/store.js";
import type { RoutineRegistry } from "../routine/registry.js";
import { routineAgenda } from "./routine/routine.js";
import { readSettings, applySettings } from "./settings/settings.js";
import { configFilePath } from "../config/index.js";
import { createCatalogHandlers } from "./models/app-catalog.js";
import { createDictationHandlers } from "./app-dictation.js";
import { createSetupHandlers } from "./app-setup.js";
import type { AppBase } from "./app-bootstrap.js";
import type { ModelsSubsystem } from "./models/app-models.js";
import type { VoiceSubsystem } from "./app-voice.js";
import type { MemorySubsystem } from "./app-memory.js";
import type { Tools } from "./app-tools.js";
import type { LiveSettings } from "./settings/app-live-settings.js";
import type { UpdateWiring } from "./app-update.js";
import type { McpWiring } from "./app-mcp.js";

export interface PushOptionsDeps {
  base: AppBase;
  models: ModelsSubsystem;
  voice: VoiceSubsystem;
  memory: MemorySubsystem;
  tools: Tools;
  live: LiveSettings;
  updateService: UpdateWiring;
  mcp: McpWiring;
  rawConfig: unknown;
  routineSyncRef: { fn?: (records: RoutineJobRecord[]) => void };
  getRoutine: () => RoutineRegistry;
  gatewayRef: { current?: Gateway };
}

export function createPushOptions(deps: PushOptionsDeps): PushOptions {
  const {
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
    getRoutine,
    gatewayRef,
  } = deps;
  const { dataDir, google } = base;
  const catalogHandlers = createCatalogHandlers({ base, models });
  return {
    dataDir,
    designer: appDesigner(models),
    google,
    // Open turns with a durable checkpoint are resumed after boot; the push queue must not
    // close them as failed.
    resumableTurnIds: activeTurnIds(dataDir),
    resolveSession: (id) => resolveSessionId(dataDir, id),
    sessionName: (id) => getSession(dataDir, id)?.name,
    update: {
      status: (force) => updateService.status(force === true),
      apply: () => updateService.apply(),
    },
    stopSession: async (id) => gatewayRef.current?.stopSession(id),
    onSessionsChanged: async () => {
      routineSyncRef.fn?.(await loadRoutineJobs(dataDir));
    },
    tuning: live.tuning,
    transcribe: async (audio, name) => {
      const result = await transcribeAudio(audio, { filename: name, ...voice.sttRuntime() });
      return result.ok ? result.text : null;
    },
    voice: createVoiceHandlers({
      dataDir,
      voiceSettings: voice.voiceSettings,
      sttSettings: voice.sttRuntime,
      models: () => voice.snapshot(),
      prepare: (options) => voice.prepare(options),
    }),
    memory: {
      prepare: (options) => memory.prepare(options),
    },
    dictation: createDictationHandlers({ voice, computer: tools.computer }),
    subagents: (sessionId) => {
      const items = activeSubagents()
        .filter((item) => item.sessionId === sessionId)
        .map(({ id, name }) => ({ id, name }));
      return { active: items.length, items };
    },
    computer: () => tools.computer.status(),
    inventory: () => ({
      mcp: tools.mcp.inventory(),
      loading: mcp.isReloading(),
    }),
    settings: {
      read: () => readSettings(live.settingsDeps),
      apply: (patch: unknown) => applySettings(patch, live.settingsDeps),
    },
    usage: (days) =>
      summarizeUsage(dataDir, days, {
        sessionNames: new Map(listSessions(dataDir).map((session) => [session.id, session.name])),
      }),
    mcp: {
      list: () => listMcpServers(dataDir, rawConfig, tools.mcp.inventory()),
      add: async (input: unknown) => {
        upsertMcpServer(dataDir, input);
        await mcp.loadMcp();
      },
      remove: async (name: unknown) => {
        removeMcpServer(dataDir, name);
        await mcp.loadMcp();
      },
      setAccess: async (name: unknown, access: unknown) => {
        setMcpServerAccess(dataDir, name, access);
        await mcp.loadMcp();
      },
      reload: async () => {
        await mcp.loadMcp();
      },
    },
    permissions: {
      policy: base.policy,
      registry: tools.registry,
      configPath: configFilePath(),
    },
    modelProfiles: {
      configPath: configFilePath(),
      list: () => models.modelProfiles,
      replace: models.replaceModelProfiles,
      inUse: async (id) => {
        if (listSessions(dataDir).some((session) => session.modelProfile === id)) return true;
        const jobs = await loadRoutineJobs(dataDir);
        return jobs.some((job) =>
          job.profile !== undefined && (job.profile === id || models.resolveProfileId(job.profile) === id),
        );
      },
    },
    decisionModel: {
      configPath: configFilePath(),
      read: () => models.decisionModel,
      replace: models.replaceDecisionModel,
    },
    catalog: catalogHandlers.catalog,
    routines: () => routineAgenda(dataDir, getRoutine()),
    setRoutineProfile: async (id, profile) => {
      const records = await setRoutineProfile(dataDir, id, profile);
      if (records !== undefined) routineSyncRef.fn?.(records);
      return records !== undefined;
    },
    connectors: catalogHandlers.connectors,
    clients: catalogHandlers.clients,
    providers: catalogHandlers.providers,
    setup: createSetupHandlers({ base, models, voice, memory }),
  };
}
