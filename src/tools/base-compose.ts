import type { Tool } from "ai";
import { env } from "../env.js";
import { createRoutineJobTool } from "../routine/tool.js";
import { createRecordTool } from "../record/tool.js";
import { createTodoTool } from "./todo/todo.js";
import { createSessionsTool } from "./sessions.js";
import { assertWithinRoots } from "./paths.js";
import { createTranscribeTool } from "../voice/transcribe.js";
import { appendActivityReport, localDate } from "../memory/journal.js";
import { createProcessManageTool } from "./process/process-tool.js";
import { createBrowserTool } from "./browser/browser.js";
import { createComputerTool } from "./computer/index.js";
import { createVaultTool } from "./vault.js";
import { createCallTool } from "./call.js";
import { createGoogleTools } from "../integrations/tools.js";
import { createSendMessageTool } from "./send-message.js";
import { withGate } from "./base-helpers.js";
import { createFileTools, readAudioFor } from "./base-files.js";
import { createBashTool } from "./base-shell.js";
import { createUiTools } from "./base-ui.js";
import { createSearchTools } from "./base-search.js";
import { createDomainTools } from "./base-domain.js";
import type { ToolContext } from "./context/context-types.js";

export function createBaseTools(ctx: ToolContext): Record<string, Tool> {
  const readableRoots = ctx.readableRoots;
  const { read, write, edit, filePath } = createFileTools(ctx);
  const bash = createBashTool(ctx);
  const { clarify, widget } = createUiTools(ctx);
  const { searchFiles, searchHistory } = createSearchTools(ctx, filePath);

  const routine = withGate(
    ctx,
    "routine",
    createRoutineJobTool({
      dataDir: ctx.dataDir,
      readableRepairPath: (path) => assertWithinRoots(path, readableRoots, "readable"),
      appendDreamingJournal: async (summary) => {
        const date = localDate();
        await appendActivityReport(ctx.dataDir, date, `[dreaming] ${summary}`, ctx.memoryOpts, `dreaming:${date}`, {
          routine: "dreaming",
          source: "routine",
        });
      },
      ...(ctx.routineRecoverSessions === true ? { recoverSessions: true } : {}),
      mainModel: env.model,
      drawWidget: async (title, brief) => (await ctx.designer?.widget(title, brief)) ?? null,
      ...(ctx.routineModelError !== undefined ? { getModelError: ctx.routineModelError } : {}),
      ...(ctx.routineProfiles !== undefined ? { profileNames: ctx.routineProfiles } : {}),
      ...(ctx.routineProfileId !== undefined ? { profileIdFor: ctx.routineProfileId } : {}),
      ...(ctx.routineModelName !== undefined ? { modelNameFor: ctx.routineModelName } : {}),
      ...(ctx.agentId !== undefined ? { agentId: ctx.agentId } : {}),
      ...(ctx.skillsDir !== undefined ? { skillsDir: ctx.skillsDir } : {}),
      ...(ctx.routineExecute === undefined ? {} : { execute: ctx.routineExecute }),
      ...(ctx.routineStatus ? { status: ctx.routineStatus } : {}),
      ...(ctx.routineSync !== undefined ? { onChange: ctx.routineSync } : {}),
      ...(ctx.workdirRoot !== undefined ? { workdirRoot: ctx.workdirRoot } : {}),
    }),
  );

  const transcribe = withGate(
    ctx,
    "transcribe",
    createTranscribeTool({
      readAudio: (path) => readAudioFor(ctx, path),
      ...(ctx.transcribeSettings !== undefined ? { settings: ctx.transcribeSettings } : {}),
    }),
  );

  const { memory, manual } = createDomainTools(ctx);

  const baseTools: Record<string, Tool> = {
    read,
    write,
    edit,
    bash,
    computer: createComputerTool(ctx, ctx.computer),
    clarify,
    widget,
    search_files: searchFiles,
    search_history: searchHistory,
    memory,
    manual,
    routine,
    todo: withGate(ctx, "todo", createTodoTool({ dataDir: ctx.dataDir })),
    sessions: withGate(ctx, "sessions", createSessionsTool({
      dataDir: ctx.dataDir,
      ...(ctx.memoryOpts === undefined ? {} : { opts: ctx.memoryOpts }),
      ...(ctx.sessionsChanged === undefined ? {} : { onChanged: ctx.sessionsChanged }),
    })),
    record: withGate(ctx, "record", createRecordTool({ dataDir: ctx.dataDir })),
    transcribe,
  };
  if (ctx.processes !== undefined) {
    baseTools["process_manage"] = createProcessManageTool(ctx, ctx.processes);
  }
  if (ctx.browser !== undefined) {
    baseTools["browser"] = createBrowserTool(ctx, ctx.browser);
    baseTools["vault"] = createVaultTool(ctx, ctx.browser);
  }
  if (ctx.startCall !== undefined) baseTools["call"] = createCallTool(ctx, ctx.startCall);
  if (ctx.sendRef !== undefined) {
    baseTools["send_message"] = createSendMessageTool(ctx, ctx.sendRef);
  }
  if (ctx.google?.available === true) {
    Object.assign(baseTools, createGoogleTools(ctx, ctx.google));
  }
  return baseTools;
}
