import type { Tool } from "ai";
import { randomUUID } from "node:crypto";
import { CALL_STARTED } from "../gateway/call/call-mode.js";
import { VoiceChannel } from "../gateway/call/channel-state.js";
import { channelPreApprover } from "../gateway/channel.js";
import type { ChannelDelivery } from "../gateway/channel.js";
import type { Channel, Incoming } from "../gateway/index.js";
import { log } from "../logger.js";
import { appendActivityReport, localDate } from "../memory/journal.js";
import { routineTitle } from "../routine/title.js";
import { getSession } from "../session/index.js";
import type { Policy } from "../tools/policy.js";
import { withRunScope } from "../tools/run-scope.js";
import { createRoutineSendTool, type SendRef } from "../tools/send-message.js";
import { TODO_REVIEW_OWNER_PREFIX } from "../tools/todo/todo.js";
import { TODO_FOLLOWUP_MESSAGE_NAME } from "../tools/todo/todo-followup.js";
import { runRoutineModel } from "./routine/routine-model.js";
import type { RoutineModelChoice } from "./routine/routine-types.js";
import type { ProviderFor } from "./turn/turn.js";

export interface TodoReviewResult {
  delivered: boolean;
  queued: boolean;
  silent: boolean;
}

export interface TodoReviewNotification {
  status: ChannelDelivery;
  error?: string;
}

export interface TodoReviewDeps {
  dataDir: string;
  policy: Policy;
  channels: Channel[];
  modelFor: (profile?: string) => RoutineModelChoice;
  getRoutineTools: () => Record<string, Tool>;
  buildSystem: (
    model: string,
    tools: Record<string, Tool>,
    role: "todo-review",
  ) => Promise<string>;
  createProviderFor: ProviderFor;
  notify: (text: string, target: { sessionId: string }) => Promise<TodoReviewNotification | void>;
  signal?: AbortSignal;
  runOnce?: typeof import("../llm/loop.js").runOnce;
}

export type TodoReviewFn = (msg: Incoming, shouldStart?: () => Promise<boolean>) => Promise<TodoReviewResult>;

const SKIPPED: TodoReviewResult = { delivered: false, queued: false, silent: true };

function combinedSignal(msg: Incoming, stop?: AbortSignal): AbortSignal | undefined {
  const signals = [stop, msg.signal].filter((signal): signal is AbortSignal => signal !== undefined);
  if (signals.length === 0) return undefined;
  return signals.length === 1 ? signals[0] : AbortSignal.any(signals);
}

export function createTodoReviewer(deps: TodoReviewDeps): TodoReviewFn {
  const { dataDir, policy, channels, modelFor, getRoutineTools, buildSystem, createProviderFor, notify } = deps;
  return async (msg, shouldStart) => {
    if (shouldStart !== undefined && !(await shouldStart())) return SKIPPED;
    const signal = combinedSignal(msg, deps.signal);
    signal?.throwIfAborted();
    const destination = (msg.sessionId ?? "").trim();
    if (destination === "" || getSession(dataDir, destination) === undefined) return SKIPPED;

    const chosen = modelFor();
    if (chosen.modelError !== undefined) throw new Error(chosen.modelError);
    const { model, fallback } = chosen;

    const tools: Record<string, Tool> = { ...getRoutineTools() };
    const voice = new VoiceChannel();
    voice.initiatorKind = "routine";
    voice.initiatorTitle = routineTitle(TODO_FOLLOWUP_MESSAGE_NAME, "Todo review");
    const sendRef: SendRef = { used: false, silent: false };
    tools["send_message"] = createRoutineSendTool({ dataDir, policy }, sendRef);
    const system = await buildSystem(model.trim(), tools, "todo-review");
    const approver = channelPreApprover(channels, destination, signal);
    const scope = {
      voice,
      sendRef,
      sessionId: `todo-review-${randomUUID()}`,
      chatSessionId: destination,
      approver,
      routineName: `${TODO_REVIEW_OWNER_PREFIX}${destination}`,
      ...(chosen.capabilities !== undefined ? { capabilities: { ...chosen.capabilities } } : {}),
      ...(signal !== undefined ? { signal } : {}),
    };
    await voice.drive(msg.text, signal, undefined, async (message, runSignal, first) => {
      if (!first) scope.sendRef = { used: false, silent: false };
      const instruction = voice.live
        ? `${system}\n${CALL_STARTED}`
        : system;
      return withRunScope({ ...scope, signal: runSignal }, () => runRoutineModel(() => ({ model, fallback }), instruction, message, tools, {
        createProviderFor,
        ...(deps.runOnce !== undefined ? { runOnce: deps.runOnce } : {}),
      }, runSignal));
    });

    const logJournal = (body: string, date = localDate()) =>
      appendActivityReport(dataDir, date, body, undefined, undefined, { sessionId: destination, source: "todo-review" })
        .catch((error) => log.error(`[todo-review] activity report failed: ${error instanceof Error ? error.message : String(error)}`));

    const finalRef = scope.sendRef;
    if (finalRef.silent || !finalRef.used || finalRef.stagedText === undefined || finalRef.stagedText.trim() === "") {
      await logJournal("[todo-review] Task review finished with no changes or notices.");
      return SKIPPED;
    }
    signal?.throwIfAborted();
    // Revalidate the destination again so a chat deleted during the run receives nothing.
    if (getSession(dataDir, destination) === undefined) return SKIPPED;
    const outcome = await notify(finalRef.stagedText, { sessionId: destination });
    const status = outcome?.status ?? "delivered";
    if (status === "failed") {
      throw new Error(`todo review delivery failed${outcome?.error !== undefined ? `: ${outcome.error}` : ""}`);
    }
    await logJournal(`[todo-review] ${finalRef.stagedText.trim().slice(0, 4000)}`);
    return { delivered: status === "delivered", queued: status === "queued", silent: false };
  };
}
