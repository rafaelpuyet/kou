import { appDesigner } from "./app-designer.js";
import { join } from "node:path";
import { PushChannel } from "../gateway/index.js";
import type { Channel } from "../gateway/index.js";
import { ToolRegistry, createBaseTools } from "../tools/registry.js";
import { ProcessRegistry } from "../tools/process/process.js";
import { BrowserSession } from "../tools/browser/browser.js";
import { BrowserHandoffHub } from "../tools/browser/browser-handoff.js";
import { ComputerController } from "../tools/computer/index.js";
import { McpManager } from "../mcp/manager.js";
import { buildMcpCatalog } from "../mcp/tools.js";
import { createSpeakTool } from "../voice/speak.js";
import { createClassifyTool } from "../tools/classify.js";
import { skillTool, SKILL_TOOL } from "../skills/index.js";
import { productSkillsDir, skillsDirsFor } from "../skills/locate.js";
import { syncProductSkills } from "../skills/product.js";
import { createCodemodeTool } from "../tools/codemode/index.js";
import { CODEMODE_TOOL_NAME } from "../tools/codemode/constants.js";
import { defaultSessionId } from "../session/index.js";
import { withFallback } from "../llm/fallback.js";
import { withUsageOrigin } from "../tools/run-scope.js";
import { runOnce } from "../llm/loop.js";
import { FIELD_VERDICT_INSTRUCTION, buildFieldVerdictPrompt, parseFieldVerdicts } from "../vault/classifier.js";
import { log } from "../logger.js";
import type { SendRef, ReactRef } from "../tools/send-message.js";
import type { RoutineExecuteFn } from "../routine/tool.js";
import type { RoutineJobRecord } from "../routine/store.js";
import type { RoutineRegistry } from "../routine/registry.js";
import type { AppBase } from "./app-bootstrap.js";
import type { ModelsSubsystem } from "./models/app-models.js";
import type { VoiceSubsystem } from "./app-voice.js";
import type { MemorySubsystem } from "./app-memory.js";

interface RegisterToolsDeps {
  base: AppBase;
  models: ModelsSubsystem;
  voice: VoiceSubsystem;
  memory: MemorySubsystem;
  opts: { channels?: Channel[]; workdirRoot?: string };
  channelNames: string[];
  routineExecRef: { fn?: RoutineExecuteFn };
  routineSyncRef: { registry?: RoutineRegistry; fn?: (records: RoutineJobRecord[]) => void };
  getPushChannel: () => PushChannel | undefined;
}

export async function registerTools(deps: RegisterToolsDeps) {
  const { base, models, voice, memory, opts, channelNames } = deps;
  const { dataDir, policy, memoryLimits, memoryOpts, memoryRoot, google } = base;
  const { routineExecRef, routineSyncRef, getPushChannel } = deps;
  // Skills: per-profile dir (state), falling back to the shared/bundled dir (code).
  const skillsDirs = skillsDirsFor(dataDir, productSkillsDir());
  // Seed the installation's skills from the product's before anything reads the
  // index: the agent works on its own copy, and a later update refreshes only
  // the copies nobody touched.
  const productSync = await syncProductSkills(skillsDirs);
  if (productSync.added.length > 0 || productSync.refreshed.length > 0) {
    log.info(
      `[skills] product seeded=${productSync.added.length} refreshed=${productSync.refreshed.length}`,
    );
  }


  const processes = new ProcessRegistry();
  const browser = new BrowserSession(
    { profileDir: join(dataDir, "browser-profile") },
    { tabsPath: join(dataDir, "browser-tabs.json") },
  );
  const browserHandoff = new BrowserHandoffHub(browser);
  const computer = new ComputerController();
  const mcp = new McpManager();
  const registry = new ToolRegistry();
  const sendRef: SendRef = { used: false, silent: false };
  const reactRef: ReactRef = {};
  const pushAvailable =
    opts.channels?.some((channel) => channel instanceof PushChannel) ??
    channelNames.includes("push");
  registry.registerAll(
    createBaseTools({
      dataDir,
      agentId: defaultSessionId(dataDir),
      policy,
      processes,
      browser,
      browserHandoff,
      computer,
      memoryLimits,
      routineRecoverSessions: true,
      memoryEmbedder: memory.memoryEmbedder,
      memoryReranker: memory.memoryReranker,
      memoryDir: memoryRoot,
      memoryOpts,
      ...(opts.workdirRoot !== undefined ? { workdirRoot: opts.workdirRoot } : {}),
      skillsDir: skillsDirs,
      sendRef,
      reactRef,
      ...(pushAvailable
        ? {
            startCall: (reason, context, initiator, signal, owner, chatSessionId) =>
              getPushChannel()?.ring(reason, context, initiator, signal, owner, chatSessionId) ??
              Promise.resolve({ answered: false, reason: "The push channel is unavailable." }),
            settledPayment: (payment, result, reason) => getPushChannel()?.settledPayment(payment, result, reason) ?? "missing",
          }
        : {}),
      answerModel: models.answerModel,
      capabilities: models.capabilities,
      // Same model as the session, backup included, in a clean context: it only reads what the
      // page declares, never a value and never a write. A failed call leaves the heuristics.
      classifyFields: async (facts, kind) => {
        const chosen = models.resolveModel();
        if (chosen.modelError !== undefined || chosen.model === "") return null;
        try {
          const ran = await withFallback({
            observe: chosen.observe,
            primary: chosen.model,
            ...(chosen.fallback !== "" ? { fallback: chosen.fallback } : {}),
            sameModelRetries: 0,
            run: (m) =>
              withUsageOrigin("system", () =>
                runOnce({
                  model: models.createProviderFor(m).model,
                  system: FIELD_VERDICT_INSTRUCTION,
                  messages: [{ role: "user", content: buildFieldVerdictPrompt(facts, kind) }],
                  maxOutputTokens: 800,
                }),
              ),
          });
          return parseFieldVerdicts(ran.result.text, facts.length);
        } catch (err) {
          log.info(
            `[vault] field classifier unavailable: ${err instanceof Error ? err.message : String(err)}`,
          );
          return null;
        }
      },
      designer: appDesigner(models),
      routineExecute: (job, userMessage, routineOpts) => {
        if (routineExecRef.fn === undefined) throw new Error("routine executor not ready");
        return routineExecRef.fn(job, userMessage, routineOpts);
      },
      routineModelError: (profile?: string) => models.modelForProfile(profile).modelError,
      routineProfiles: models.profileNames,
      routineProfileId: (input: string) => models.resolveProfileId(input),
      routineModelName: (profile?: string) => models.modelForProfile(profile).model,
      routineStatus: () => routineSyncRef.registry?.listStatus() ?? [],
      routineSync: (records) => routineSyncRef.fn?.(records),
      sessionsChanged: () => {
        getPushChannel()?.sessionsChanged();
      },
      transcribeSettings: () => voice.sttRuntime(),
      google,
    }),
  );
  registry.register("speak", createSpeakTool({ dataDir, settings: voice.voiceSettings }));
  registry.register(SKILL_TOOL, skillTool(skillsDirs, policy));
  // External tools (MCP) are reached only through codemode; core tools stay native.
  const mcpCatalog = () => buildMcpCatalog(mcp.catalog());
  const classify = createClassifyTool({ dataDir, policy }, (request, signal) =>
    models.classify(request, signal),
  );
  registry.register(
    CODEMODE_TOOL_NAME,
    createCodemodeTool(
      { dataDir, policy },
      { catalog: mcpCatalog, coreTools: () => ({ ...registry.toToolSet(), classify }) },
    ),
  );

  return { registry, processes, browser, browserHandoff, computer, mcp, mcpCatalog, skillsDirs };
}

export type Tools = Awaited<ReturnType<typeof registerTools>>;
