import { mkdir } from "node:fs/promises";
import { resolveTimezone, ensureDataDirs, loadConfig } from "../config/index.js";
import type { KouConfig } from "../config/index.js";
import { configureLogging, log } from "../logger.js";
import { acquireInstanceLock } from "./lock.js";
import { TelemetryService } from "../telemetry/service.js";
import { ensureSessions, migrateLegacy } from "../session/index.js";
import { memoryDirFor, profileDir } from "../memory/loader.js";
import { configureModelCache } from "../local-runtime/model.js";
import { configureLocalRuntime } from "../local-runtime/runtime.js";
import { seedDefaultRoutineJobs } from "../routine/store.js";
import { Policy, policyOptionsFromConfig } from "../tools/policy.js";
import { GoogleService } from "../integrations/google.js";
import {
  pruneRemovedConnectorEntries,
  providerOfConnector,
  readOriginSources,
} from "../llm/connectors/index.js";
import { registerCredential, registerSourceCredential } from "../llm/credentials.js";
import { createAppState } from "./app-state.js";
import type { AppState } from "./app-state.js";

export interface AppBase {
  config: KouConfig;
  dataDir: string;
  telemetry: TelemetryService;
  releaseInstanceLock: () => void;
  memoryLimits: { user: number; memory: number };
  sharedMemoryDir: string;
  memoryOpts: { memoryDir?: string };
  memoryRoot: string;
  policy: Policy;
  google: GoogleService;
  provisioningEnabled: boolean;
  state: AppState;
}

export async function bootstrapApp(): Promise<AppBase> {
  const config = loadConfig();
  // Apply the user's timezone BEFORE anything reads local time: cron schedules
  // (`setHours`), `date`, and the runtime block all follow this single standard.
  const tz = resolveTimezone(config.timezone);
  if (tz !== "") process.env.TZ = tz;
  const dataDir = await ensureDataDirs(config);
  // Logging first: everything logged before this line only reached stdout.
  configureLogging({ dataDir });
  const telemetry = new TelemetryService({ dataDir });
  log.info(
    `[time] timezone=${tz || "(system default)"} local=${new Date().toLocaleString("en-GB")}`,
  );
  // Before anything opens a channel: a second daemon on this data folder would
  // poll the same bot and steal messages from the first.
  const releaseInstanceLock = acquireInstanceLock(dataDir);
  ensureSessions(dataDir);
  const memoryLimits = { user: config.memory.userCharLimit, memory: config.memory.memoryCharLimit };
  const sharedMemoryDir = config.memoryDir.trim();
  const memoryOpts = {
    ...(sharedMemoryDir !== "" ? { memoryDir: sharedMemoryDir } : {}),
  };
  const memoryRoot = profileDir(dataDir);
  // The memory folder is shared configuration: create it so a fresh install has
  // somewhere to write knowledge and journals before the first search.
  await mkdir(memoryDirFor(dataDir, memoryOpts), { recursive: true });
  // memory_search lanes: embeddings enable the semantic lane (always on: local by default,
  // or an HTTP endpoint); the reranker refines the fused top-K and can be turned off.
  // Their in-process ONNX models are cached under DATA_DIR (writable, persistent,
  // on the volume) instead of inside node_modules (root-owned in the image).
  configureModelCache(dataDir);
  configureLocalRuntime(dataDir);

  // Clean install: seed the default system files (identity files are seeded on
  // load; here we seed the routine stores) so a fresh install ships with everything
  // it needs, instead of a skill creating them on demand.
  if (await seedDefaultRoutineJobs(dataDir))
    log.info("[routine] seeded default routines (dreaming, journal-close)");
  const mig = await migrateLegacy(dataDir);
  if (mig.messages > 0) {
    log.info(
      `[session] migrated ${mig.messages} messages JSONL→SQLite (agents: ${mig.agents.join(",")})`,
    );
  }

  const policy = new Policy(policyOptionsFromConfig({ permissions: config.permissions }, dataDir));
  const google = new GoogleService({
    dataDir,
    clientId: process.env["GOOGLE_CLIENT_ID"],
    clientSecret: process.env["GOOGLE_CLIENT_SECRET"],
    redirectUri: process.env["GOOGLE_REDIRECT_URI"],
  });

  // A synchronized credential keeps only its source: every request re-reads it, so the owning
  // client can rotate it and no copy stays here. If the source is gone, the turn says so with a
  // readable reason; nothing is blocked and no older key is used instead.
  const prunedConnectorFiles = pruneRemovedConnectorEntries(process.cwd(), dataDir);
  if (prunedConnectorFiles.length > 0) {
    log.info(
      `[connectors] pruned entries of retired connectors from ${prunedConnectorFiles.join(", ")} (backup kept as .bak)`,
    );
  }
  const originSources = await readOriginSources({
    dataDir,
    onError: (source, reason) => log.warn(`[connectors] could not re-read ${source}: ${reason}`),
  });
  const originProviders: string[] = [];
  for (const origin of originSources) {
    if (origin.credential !== undefined) {
      registerCredential(origin.credential);
      originProviders.push(origin.credential.provider);
      continue;
    }
    const provider = providerOfConnector(origin.connector);
    if (provider !== undefined) {
      registerSourceCredential(provider, { connector: origin.connector, source: origin.source });
    }
  }
  if (originProviders.length > 0) {
    log.info(`[connectors] credentials synchronized: ${originProviders.join(", ")}`);
  }

  const provisioningEnabled = process.env["NODE_TEST_CONTEXT"] === undefined;
  const state = createAppState(config, dataDir);
  return {
    config,
    dataDir,
    telemetry,
    releaseInstanceLock,
    memoryLimits,
    sharedMemoryDir,
    memoryOpts,
    memoryRoot,
    policy,
    google,
    provisioningEnabled,
    state,
  };
}
