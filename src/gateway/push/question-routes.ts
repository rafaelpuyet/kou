import type { IncomingMessage, ServerResponse } from "node:http";
import type { PushChannelContext } from "./context.js";
import { answer } from "./approvals.js";
import { answerAudio } from "./questions.js";

export async function handleQuestionRoutes(
  ctx: PushChannelContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  if (method === "POST" && url.pathname === "/answer") {
    await answer(ctx, req, res);
    return true;
  }
  if (method === "POST" && url.pathname === "/answer/audio") {
    await answerAudio(ctx, req, res, url.searchParams);
    return true;
  }
  return false;
}

