import type { IncomingMessage, ServerResponse } from "node:http";
import type { PushChannelContext } from "./context.js";
import { authorize } from "./auth.js";
import { json } from "./http.js";
import { handleAdminRoutes } from "./admin-routes.js";
import { handleCallRoutes } from "./call-routes.js";
import { handleChatRoutes } from "./chat-routes.js";
import { handleClientRoutes } from "./client-routes.js";
import { handleConnectorRoutes } from "./connector-routes.js";
import { handleDevicesRoutes } from "./devices-routes.js";
import { handleDictationRoutes } from "./dictation-routes.js";
import { handleHistory } from "./history-routes.js";
import { handleMediaRoutes } from "./media-routes.js";
import { handleMemoryRoutes } from "./memory-routes.js";
import { handlePair } from "./pair-routes.js";
import { handlePending } from "./pending-routes.js";
import { handleKeyedProviders, handleProviderRoutes } from "./provider-routes.js";
import { handleQuestionRoutes } from "./question-routes.js";
import { handleRoutineRoutes } from "./routine-routes.js";
import { handleSessionRoutes } from "./session-routes.js";
import { handleSetupRoutes } from "./setup-routes.js";
import { handleVoiceRoutes } from "./voice-routes.js";
import {
  handleGoogleAuthed,
  handleGoogleCallback,
  handleHealth,
  handleHostCommand,
  handleServerAuthed,
  handleTicket,
  handleViewMedia,
} from "./server-routes.js";
import { vaultRoute } from "./vault-routes.js";

export async function route(
  ctx: PushChannelContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const method = req.method ?? "GET";

  if (await handleHealth(ctx, req, res, url, method)) return;
  if (await handlePair(ctx, req, res, url, method)) return;
  if (await handleGoogleCallback(ctx, req, res, url, method)) return;
  if (await handleTicket(ctx, req, res, url, method)) return;
  if (await handlePending(ctx, req, res, url, method)) return;
  if (await handleViewMedia(ctx, req, res, url, method)) return;
  if (await handleHostCommand(ctx, req, res, url, method)) return;
  if (await handleKeyedProviders(ctx, req, res, url, method)) return;
  if (!authorize(ctx, req)) {
    json(res, 401, { error: "unauthorized" });
    return;
  }
  if (await handleGoogleAuthed(ctx, req, res, url, method)) return;
  if (await vaultRoute(ctx, req, res, method, url)) return;
  if (await handleServerAuthed(ctx, req, res, url, method)) return;
  if (await handleMediaRoutes(ctx, req, res, url, method)) return;
  if (await handleChatRoutes(ctx, req, res, url, method)) return;
  if (await handleCallRoutes(ctx, req, res, url, method)) return;
  if (await handleQuestionRoutes(ctx, req, res, url, method)) return;
  if (await handleHistory(ctx, req, res, url, method)) return;
  if (await handleSessionRoutes(ctx, req, res, url, method)) return;
  if (await handleSetupRoutes(ctx, req, res, url, method)) return;
  if (await handleRoutineRoutes(ctx, req, res, url, method)) return;
  if (await handleClientRoutes(ctx, req, res, url, method)) return;
  if (await handleConnectorRoutes(ctx, req, res, url, method)) return;
  if (await handleProviderRoutes(ctx, req, res, url, method)) return;
  if (await handleVoiceRoutes(ctx, req, res, url, method)) return;
  if (await handleMemoryRoutes(ctx, req, res, url, method)) return;
  if (await handleDictationRoutes(ctx, req, res, url, method)) return;
  if (await handleAdminRoutes(ctx, req, res, url, method)) return;
  if (await handleDevicesRoutes(ctx, req, res, url, method)) return;

  json(res, 404, { error: "not found" });
}
