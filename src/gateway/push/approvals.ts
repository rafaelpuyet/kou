import { AnswerRequestSchema, type TextParams } from "@kou/protocol";
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { approvalTimeoutMs } from "../../llm/loop.js";
import { redact } from "../../logger.js";
import type { PreApprovalRequest } from "../../tools/context/context.js";
import type { ApprovalAnswer } from "../../tools/policy.js";
import { fillAsksPin, requirePinSince, VaultError } from "../../vault/store.js";
import type { ApprovalDesign } from "../../view/designer/designer.js";
import { canDraw, drawApproval } from "./approval-card.js";
import { type ApprovalDetails, SECRET_FIELD, approvalDetails } from "./approval-details.js";
import { json, readBody } from "./http.js";
import type { PushChannelContext, SettleApproval } from "./context.js";
import type { PushApproval, PushOption } from "./queue.js";
import { bearer } from "./auth.js";
import { answerQuestion } from "./questions.js";
import { inSession, sessionOf } from "./session.js";
import { vaultDir } from "./vault-routes.js";

export const APPROVAL_EXPIRED = "The approval request expired without an answer";

const PREVIEW_CHARS = 180;

function approvalSnapshot(req: PreApprovalRequest): ApprovalDetails & {
  preview: string;
  args?: unknown;
  recovery?: PreApprovalRequest["recovery"];
} {
  let redacted = false;
  const safeValue = (key: string, value: unknown): unknown => {
    const safe = SECRET_FIELD.test(key)
      ? "[REDACTED]"
      : typeof value === "string"
        ? redact(value)
        : value;
    if (safe !== value) redacted = true;
    return safe;
  };
  try {
    const args = JSON.stringify(req.args, safeValue) ?? "";
    const persistArgs: unknown = redacted || args === "" ? undefined : JSON.parse(args);
    const recoveryJson = JSON.stringify(req.recovery, safeValue);
    const recovery = redacted || recoveryJson === undefined ? undefined : JSON.parse(recoveryJson);
    const shown = req.shown === undefined ? args : (JSON.stringify(req.shown, safeValue) ?? "");
    const preview = shown.length > PREVIEW_CHARS ? `${shown.slice(0, PREVIEW_CHARS)}…` : shown;
    const { details, ...cuts } = approvalDetails(req.shown ?? req.args);
    return {
      preview,
      ...(details !== undefined && details !== preview ? { details } : {}),
      ...cuts,
      args: persistArgs,
      recovery,
    };
  } catch {
    return { preview: "", detailsShortened: true };
  }
}

/** What stays in the chat of an account or a card that was used. */
async function tellUse(ctx: PushChannelContext, { use, used, automatic }: NonNullable<PreApprovalRequest["vault"]>, sessionId: string): Promise<void> {
  const id = await used;
  if (id === null) return;
  const { type, site, accounts, purchase } = use;
  const account = accounts.find((item) => item.id === id);
  const title = account?.title ?? "";
  const shop = purchase?.shop ?? purchase?.site ?? site;
  const text = purchase === undefined ? `Signed in to ${site} with ${title}` : `${purchase.amount} ${purchase.currency} to ${shop} with ${title}`;
  const notice = ctx.queue.push({
    kind: "notice",
    sessionId,
    text,
    code: `vault.${type}`,
    params: {
      title, site, shop,
      ...(account?.last4 !== undefined ? { last4: account.last4 } : {}),
      ...(purchase !== undefined ? { amount: purchase.amount, currency: purchase.currency } : {}),
      ...(use.logo !== undefined ? { logo: use.logo } : {}),
      ...(automatic ? {} : { asked: 1 }),
    },
  });
  // Who has just approved it already knows.
  if (automatic) void ctx.notify?.notify(text, notice.id, "message", { sessionId });
}

export function requestApproval(
  ctx: PushChannelContext,
  _user: string,
  req: PreApprovalRequest,
  signal?: AbortSignal,
  sessionId?: string,
): Promise<ApprovalAnswer> {
  if (signal?.aborted) return Promise.resolve("interrupted");
  if (req.vault !== undefined) void tellUse(ctx, req.vault, sessionOf(ctx, sessionId));
  if (req.vault?.automatic === true) return Promise.resolve("once");
  const requiresSignature =
    typeof req.args === "object" &&
    req.args !== null &&
    (req.args as { requiresDeviceSignature?: unknown }).requiresDeviceSignature === true;
  const requiresVaultUnlock =
    req.tool === "vault" &&
    typeof req.args === "object" &&
    req.args !== null &&
    (req.args as { action?: unknown }).action === "fill" &&
    ctx.opts.dataDir !== undefined &&
    fillAsksPin(ctx.opts.dataDir);
  const requestId = randomBytes(8).toString("hex");
  const challenge = randomBytes(32).toString("hex");
  const options: PushOption[] = [
    { id: "once", text: "Allow" },
    { id: "no", text: "No" },
  ];
  const { preview, args, recovery, ...details } = approvalSnapshot(req);
  const text = `${req.tool}: ${preview} ${req.reason}`.trim();
  const timeout = ctx.opts.approvalTimeout ?? approvalTimeoutMs();
  // The expiry travels with the event: a phone opening later knows how much is left, and the
  // history does not offer a question that no longer waits for an answer.
  const designing = canDraw(ctx, { tool: req.tool, preview, ...details });
  const event = ctx.queue.push({
    kind: "approval",
    sessionId: sessionOf(ctx, sessionId),
    requestId,
    text,
    options,
    expiresAt: Date.now() + timeout,
    tool: req.tool,
    args,
    recovery,
    preview,
    ...details,
    ...(req.reasonCode !== undefined ? { reasonCode: req.reasonCode } : {}),
    ...(req.reasonParams !== undefined ? { reasonParams: req.reasonParams } : {}),
    ...(requiresSignature ? { challenge, requiresSignature: true } : {}),
    ...(requiresVaultUnlock ? { requiresVaultUnlock: true } : {}),
    ...(designing ? { designing } : {}),
    ...(req.vault !== undefined ? { vault: req.vault.use } : {}),
  });
  const notificationBody =
    req.reason.trim() !== "" ? `${req.tool}: ${req.reason}`.trim() : req.tool.trim() || "Approval required";
  void ctx.notify?.notify(notificationBody, event.id, "approval", {
    sessionId: event.sessionId,
    requestId,
    expiresAt: event.expiresAt,
    ...(req.reasonCode !== undefined ? { approvalReasonCode: req.reasonCode } : {}),
    ...(req.reasonParams !== undefined ? { approvalReasonParams: req.reasonParams } : {}),
    ...(req.tool.trim() !== "" ? { tool: req.tool } : {}),
    ...(requiresSignature ? { requiresSignature: true } : {}),
  });

  return new Promise((resolve) => {
    trackApproval(ctx, event, resolve, signal);
    const entry = ctx.approvals.get(requestId);
    if (entry !== undefined && req.vault !== undefined) entry.choose = req.vault.choose;
    if (designing) void drawApproval(ctx, event, req.about);
  });
}

export async function restorePrompts(ctx: PushChannelContext): Promise<void> {
  const pending = new Map<string, PushApproval>();
  const handoffs = new Map<string, string | undefined>();
  for (const event of ctx.queue.pending()) {
    if (event.kind === "approval") pending.set(event.requestId, event);
    if (event.kind === "approval-done") pending.delete(event.requestId);
    if (event.kind === "handoff") handoffs.set(event.handoffId, event.sessionId);
    if (event.kind === "handoff-done") handoffs.delete(event.handoffId);
  }
  for (const [handoffId, sessionId] of handoffs) {
    ctx.queue.push({ kind: "handoff-done", sessionId, handoffId, status: "expired" });
  }
  for (const event of pending.values()) {
    if (ctx.approvals.has(event.requestId)) continue;
    if (event.expiresAt <= Date.now()) {
      closeApproval(ctx, event, "expired", APPROVAL_EXPIRED);
      continue;
    }
    try {
      if (ctx.prepareApproval === undefined) throw new Error("Approval recovery is unavailable");
      const resume = await ctx.prepareApproval(event);
      trackApproval(ctx, event, (side) => {
        if (side === "once" || side === "no") {
          return resume(side).catch((err: unknown) => approvalNotice(ctx, event, err));
        }
      });
      if (event.designing) void drawApproval(ctx, event);
    } catch (err) {
      closeApproval(ctx, event, "unavailable", approvalError(ctx, err));
    }
  }
}

export function trackApproval(ctx: PushChannelContext, event: PushApproval, settle: SettleApproval, signal?: AbortSignal): void {
  const finish = (side: ApprovalAnswer, preserve = false): ReturnType<SettleApproval> => {
    if (!ctx.approvals.has(event.requestId)) return;
    if (!preserve)
      closeApproval(ctx, event, side, side === "expired" ? APPROVAL_EXPIRED : undefined);
    ctx.approvals.delete(event.requestId);
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    return settle(side);
  };
  const end = (side: "expired" | "interrupted"): void => {
    try {
      finish(side);
    } catch (err) {
      approvalNotice(ctx, event, err);
      finish(side, true);
    }
  };
  const timer = setTimeout(() => end("expired"), Math.max(0, event.expiresAt - Date.now()));
  timer.unref();
  const onAbort = (): void => end("interrupted");
  ctx.approvals.set(event.requestId, { event, finish, designing: event.designing === true });
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  else if (event.expiresAt <= Date.now()) end("expired");
}

export function approvalError(ctx: PushChannelContext, err: unknown): string {
  return redact(err instanceof Error ? err.message : String(err));
}

function approvalFailure(input: unknown): { reason: string; tool?: string } {
  const message = typeof input === "string" ? input : input instanceof Error ? input.message : String(input);
  if (message === APPROVAL_EXPIRED) return { reason: "expired" };
  if (message.includes("Saved tool arguments are invalid")) return { reason: "invalid-arguments" };
  if (message.includes("missing its tool call")) return { reason: "missing-call" };
  const tool = /^Tool "(.+)" is no longer available$/.exec(message)?.[1];
  if (tool !== undefined) return { reason: "tool-unavailable", tool };
  if (message.includes("tool context changed")) return { reason: "context-changed" };
  if (message.includes("Approval recovery is unavailable")) return { reason: "recovery-unavailable" };
  if (message.includes("that approval no longer exists")) return { reason: "not-found" };
  if (message.includes("Unrecognized approval response")) return { reason: "invalid-response" };
  if (message.includes("invalid or missing device signature")) return { reason: "signature-invalid" };
  if (message.includes("denied by user")) return { reason: "denied" };
  if (message.includes("did not reach the approval gate")) return { reason: "not-delivered" };
  return { reason: "unknown" };
}

export function approvalNotice(ctx: PushChannelContext, event: PushApproval, err: unknown): void {
  const detail = approvalError(ctx, err);
  const failure = approvalFailure(err);
  const params: TextParams = {
    requestId: event.requestId,
    reason: failure.reason,
    ...(failure.tool !== undefined ? { tool: failure.tool } : {}),
  };
  ctx.queue.push({
    kind: "notice",
    sessionId: event.sessionId,
    text: `Approval ${event.requestId}: ${detail}`,
    code: failure.reason === "expired" ? "approval.expired" : "approval.failed",
    params,
  });
}

export function closeApproval(ctx: PushChannelContext, event: PushApproval, side: ApprovalAnswer, reason?: string): void {
  const done = ctx.queue.push({
    kind: "approval-done",
    sessionId: event.sessionId,
    requestId: event.requestId,
    side,
    reason,
  });
  if (reason !== undefined) approvalNotice(ctx, event, reason);
  void ctx.notify?.notify(
    side === "expired" ? "Approval expired" : "Approval resolved",
    done.id,
    "approval-done",
    { sessionId: event.sessionId, requestId: event.requestId, side },
  );
}

export function waiting(
  ctx: PushChannelContext,
  sessionId = sessionOf(ctx, undefined),
): Array<{
  requestId: string;
  text: string;
  options: PushOption[];
  at: string;
  expiresAt: string;
  challenge?: string;
  requiresSignature?: boolean;
  requiresVaultUnlock?: boolean;
  tool?: string;
  reasonCode?: PushApproval["reasonCode"];
  reasonParams?: TextParams;
  preview?: string;
  details?: string;
  detailsShortened?: boolean;
  recipientsShortened?: boolean;
  callId?: string;
  designing?: true;
  card?: ApprovalDesign;
  vault?: PushApproval["vault"];
}> {
  const now = Date.now();
  const defaultId = sessionOf(ctx, undefined);
  return [...ctx.approvals.values()].flatMap(({ event: e, designing, card }) =>
    e.expiresAt > now && inSession(ctx, e, sessionId, defaultId)
      ? [
          {
            requestId: e.requestId,
            text: e.text,
            options: e.options,
            at: new Date(e.at).toISOString(),
            expiresAt: new Date(e.expiresAt).toISOString(),
            ...(e.challenge !== undefined ? { challenge: e.challenge } : {}),
            ...(e.requiresSignature === true ? { requiresSignature: true } : {}),
            ...(e.requiresVaultUnlock === true ? { requiresVaultUnlock: true } : {}),
            ...(e.tool !== undefined ? { tool: e.tool } : {}),
            ...(e.reasonCode !== undefined ? { reasonCode: e.reasonCode } : {}),
            ...(e.reasonParams !== undefined ? { reasonParams: e.reasonParams } : {}),
            ...(e.preview !== undefined ? { preview: e.preview } : {}),
            ...(e.details !== undefined ? { details: e.details } : {}),
            ...(e.detailsShortened === true ? { detailsShortened: true } : {}),
            ...(e.recipientsShortened === true ? { recipientsShortened: true } : {}),
            ...(e.callId !== undefined ? { callId: e.callId } : {}),
            ...(designing === true ? { designing } : {}),
            ...(card !== undefined ? { card } : {}),
            ...(e.vault !== undefined ? { vault: e.vault } : {}),
          },
        ]
      : [],
  );
}

export async function answer(ctx: PushChannelContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const raw = await readBody(req);
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    json(res, 400, { error: "Invalid JSON", code: "invalid_request" });
    return;
  }
  const parsed = AnswerRequestSchema.safeParse(value);
  if (!parsed.success) {
    json(res, 400, { error: "Invalid answer", code: "invalid_request" });
    return;
  }
  const body = parsed.data;
  if ("id" in body) {
    answerQuestion(ctx, res, body.id, "cancel" in body ? null : "answers" in body ? body.answers : body.answer);
    return;
  }
  const { side, requestId } = body;
  const entry = ctx.approvals.get(requestId);
  if (entry === undefined) {
    json(res, 404, { error: "that approval no longer exists", code: "approval_not_found" });
    return;
  }
  if (side !== "once" && side !== "no") {
    json(res, 400, { error: "Unrecognized approval response", code: "approval_invalid_answer" });
    return;
  }
  const event = entry.event;
  if (event.expiresAt <= Date.now()) {
    entry.finish("expired");
    json(res, 410, { error: APPROVAL_EXPIRED, code: "approval_expired" });
    return;
  }
  if (event.requiresSignature && side !== "no") {
    if (
      event.challenge === undefined ||
      !ctx.devices.verifySignature(bearer(ctx, req), event.challenge, body.signature)
    ) {
      json(res, 403, { error: "invalid or missing device signature", code: "invalid_signature" });
      return;
    }
  }
  const proposed = event.vault?.accounts[0]?.id;
  const picked = body.credentialId ?? proposed;
  // After a restart nobody holds the choice, and the request only stands for the account it proposed.
  if (side !== "no" && picked !== undefined && !(entry.choose?.(picked, body.automatic) ?? picked === proposed)) {
    json(res, 409, { error: "that account is no longer available for this request", code: "credential_unavailable" });
    return;
  }
  if (event.requiresVaultUnlock === true && side !== "no") {
    const dir = vaultDir(ctx, );
    if (dir !== undefined) {
      try {
        await requirePinSince(dir, event.at);
      } catch (err) {
        if (!(err instanceof VaultError)) throw err;
        json(res, err.status, { error: err.message, code: err.code });
        return;
      }
    }
  }
  const resolution = entry.finish(side);
  if (side === "no") await resolution;
  json(res, 200, { ok: true });
}

