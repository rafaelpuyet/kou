import type { AgentError, PushEvent, VaultUse } from "../api/models";
import { currentLocale, type MessageKey, translateNow } from "../i18n";
import { formatMoney } from "./format";
import { toolDisplayName } from "./tools";

type Params = Record<string, string | number>;

function param(params: Params, key: string): string {
  const value = params[key];
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

const ERROR_BODY_KEYS: Record<string, MessageKey> = {
  timeout: "chat.errorTimeout",
  network: "chat.errorNetwork",
  auth: "chat.errorAuth",
  rate_limit: "chat.errorRateLimit",
  model: "chat.errorModel",
  server: "chat.errorServer",
  unknown: "chat.errorUnknown",
};

export function errorBodyKey(code: string): MessageKey | null {
  return ERROR_BODY_KEYS[code] ?? null;
}

export function localizedError(error: AgentError): string {
  const message = (error.message ?? "").trim();
  return message || translateNow(ERROR_BODY_KEYS[error.code] ?? "chat.errorUnknown");
}

/** The words inside an external tool's name, which has no translation. */
function readableName(name: string): string {
  return name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").toLowerCase();
}

function approvalReasonText(code: string, params: Params, fallback: string): string {
  switch (code) {
    case "tool.ask": {
      const tool = param(params, "tool");
      return translateNow("approval.reason.toolAsk", {
        tool: tool ? toolDisplayName(tool, translateNow) : translateNow("approval.reason.generic"),
      });
    }
    case "command.ask":
      return translateNow("approval.reason.commandAsk", { pattern: param(params, "pattern") });
    case "mcp.ask":
      return translateNow("approval.reason.mcpAsk", {
        tool: readableName(param(params, "tool")),
        server: param(params, "server"),
      });
    case "mcp.ask-global":
      return translateNow("approval.reason.mcpAskGlobal", {
        tool: readableName(param(params, "tool")),
        server: param(params, "server"),
      });
    case "vault.login":
      return translateNow("approval.reason.vaultLogin");
    case "vault.card":
      return translateNow("approval.reason.vaultCard");
    case "vault.ask":
      return translateNow("approval.reason.vaultAsk");
    case "generic":
      return translateNow("approval.reason.generic");
    default:
      return fallback;
  }
}

export function isVaultApproval(event: PushEvent): boolean {
  return event.tool === "vault" || event.requiresVaultUnlock || event.reasonCode.startsWith("vault.") || event.text.startsWith("vault:");
}

/**
 * The saved item, by its owner's name for it, the open site and, when it is another one, the site that receives a card;
 * null when the server does not name the first two.
 */
export function vaultUse(event: PushEvent): { card: boolean; title: string; site: string; receiver: string } | null {
  if (event.reasonCode !== "vault.login" && event.reasonCode !== "vault.card") return null;
  try {
    const named = JSON.parse(event.details || event.preview) as Record<string, unknown> | null;
    const [title = "", site = "", receiver = ""] = [named?.title, named?.site, named?.receiver].map((value) => (typeof value === "string" ? value.trim() : ""));
    return title && site ? { card: event.reasonCode === "vault.card", title, site, receiver } : null;
  } catch {
    return null;
  }
}

/** Who is paid, by its name when the agent gave one. */
export function purchaseShop(use: VaultUse): string {
  return use.purchase?.shop || use.purchase?.site || use.site;
}

function sayUse(use: VaultUse, login: MessageKey, card: MessageKey): string {
  const { purchase, site } = use;
  return purchase
    ? translateNow(card, { amount: formatMoney(purchase.amount, purchase.currency, currentLocale()), shop: purchaseShop(use) })
    : translateNow(login, { site });
}

export function vaultOutcome(use: VaultUse, allowed: boolean): string {
  return allowed ? sayUse(use, "approval.entered", "approval.paid") : sayUse(use, "approval.notEntered", "approval.notPaid");
}

/** The request in one sentence. The arguments of a saved password or card are never part of it. */
export function approvalText(event: PushEvent, fallback: string): string {
  if (!isVaultApproval(event)) {
    return event.reasonCode ? approvalReasonText(event.reasonCode, event.reasonParams, fallback) : fallback;
  }
  if (event.vault) return sayUse(event.vault, "approval.enterSite", "approval.payShop");
  const use = vaultUse(event);
  if (use) return translateNow(use.card ? "approval.vaultCard" : "approval.vaultLogin", { title: use.title, site: use.site });
  return approvalReasonText(event.reasonCode, {}, translateNow("approval.reason.vaultAsk"));
}

const APPROVAL_FAILURE_KEYS: Record<string, MessageKey> = {
  "invalid-arguments": "approval.failure.invalidArguments",
  "missing-call": "approval.failure.missingCall",
  "tool-unavailable": "approval.failure.toolUnavailable",
  "context-changed": "approval.failure.contextChanged",
  "recovery-unavailable": "approval.failure.recoveryUnavailable",
  "not-found": "approval.failure.notFound",
  "invalid-response": "approval.failure.invalidResponse",
  "signature-invalid": "approval.failure.signatureInvalid",
  denied: "approval.failure.denied",
  "not-delivered": "approval.failure.notDelivered",
  "tool-failed": "approval.failure.toolFailed",
};

const ERROR_TITLE_KEYS: Record<string, MessageKey> = {
  timeout: "chat.errorTitleTimeout",
  network: "chat.errorTitleNetwork",
  auth: "chat.errorTitleAuth",
  rate_limit: "chat.errorTitleRateLimit",
  model: "chat.errorTitleModel",
  free_model: "chat.errorTitleModel",
  server: "chat.errorTitleServer",
};

export function errorTitleKeyOf(code: string): MessageKey {
  return ERROR_TITLE_KEYS[code] ?? "chat.errorTitleUnknown";
}

/** Which profile failed and why; older servers do not say it. */
function withCause(text: string, params: Params): string {
  const reason = param(params, "reason");
  if (!reason) return text;
  return `${text} ${translateNow("notice.cause", { profile: param(params, "profile"), reason: translateNow(errorTitleKeyOf(reason)) })}`;
}

function approvalFailureText(params: Params): string {
  const key = APPROVAL_FAILURE_KEYS[param(params, "reason")] ?? "approval.failure.unknown";
  if (key === "approval.failure.toolUnavailable") {
    return translateNow(key, { tool: param(params, "tool") });
  }
  return translateNow(key);
}

export function noticeText(code: string, params: Params, fallback: string): string {
  switch (code) {
    case "model.unavailable":
      return withCause(translateNow("notice.modelUnavailable", { profile: param(params, "profile") }), params);
    case "routine.retry":
      return withCause(translateNow("notice.routineRetry", { job: param(params, "job"), attempt: param(params, "attempt") }), params);
    case "routine.exhausted":
      return withCause(translateNow("notice.routineExhausted", { job: param(params, "job") }), params);
    case "vault.login":
      return translateNow("notice.entered", { site: param(params, "site"), title: param(params, "title") });
    case "vault.card":
      return translateNow("notice.paid", {
        shop: param(params, "shop"),
        amount: formatMoney(Number(params.amount), param(params, "currency"), currentLocale()),
      });
    case "approval.expired":
      return translateNow("notice.approvalExpired", { requestId: param(params, "requestId") });
    case "approval.failed":
      return translateNow("notice.approvalFailed", {
        requestId: param(params, "requestId"),
        reason: approvalFailureText(params),
      });
    case "call.started": {
      const base = translateNow("notice.callStarted", { origin: param(params, "origin") });
      const reason = param(params, "reason").trim();
      return reason ? `${base}: ${reason}` : base;
    }
    default:
      return fallback;
  }
}

const APPROVAL_ERROR_KEYS: Record<string, MessageKey> = {
  approval_not_found: "approval.error.notFound",
  approval_expired: "approval.error.expired",
  approval_invalid_answer: "approval.error.invalidAnswer",
  invalid_signature: "approval.error.invalidSignature",
  invalid_request: "approval.error.invalidRequest",
};

export function approvalErrorText(code: string | null | undefined, fallback: string): string {
  const key = code ? APPROVAL_ERROR_KEYS[code] : undefined;
  return key ? translateNow(key) : fallback;
}

const API_ERROR_KEYS: Record<string, MessageKey> = {
  ...APPROVAL_ERROR_KEYS,
  unauthorized: "error.401",
  internal: "error.requestFailed",
  already_linked: "error.alreadyLinked",
  full: "error.deviceLimit",
  delivery_id_conflict: "error.deliveryConflict",
  import_failed: "onboarding.providerImportFailed",
  wrong_pin: "vault.wrongPin",
  invalid_pin_format: "vault.pinFormat",
  pin_not_set: "vault.pinNotSet",
  vault_pin_not_set: "vault.pinNotSet",
  pin_already_set: "vault.pinAlreadySet",
  vault_locked: "vault.locked",
  vault_corrupt: "vault.corrupt",
  invalid_field: "approval.error.invalidRequest",
  invalid_type: "approval.error.invalidRequest",
};

/** Some routes send their stable code in `error` instead of `code`. */
export function apiErrorText(status: number, error: string, code = ""): string {
  const key = API_ERROR_KEYS[code] ?? API_ERROR_KEYS[error] ?? (status === 413 ? "error.tooLarge" : null);
  return key ? translateNow(key) : error;
}

const UPDATE_ERROR_KEYS: Record<string, MessageKey> = {
  "feed-status": "update.error.feedStatus",
  "invalid-manifest": "update.error.invalidManifest",
  "signature-invalid": "update.error.signatureInvalid",
  "feed-timeout": "update.error.feedTimeout",
  "download-status": "update.error.downloadStatus",
  "download-verification": "update.error.downloadVerification",
  incomplete: "update.error.incomplete",
  "download-timeout": "update.error.downloadTimeout",
  none: "update.error.none",
  "not-ready": "update.error.notReady",
  "server-start": "update.error.serverStart",
  extract: "update.error.extract",
};

const UPDATE_ERROR_TEXT_KEYS: Record<string, MessageKey> = {
  "The update feed returned an invalid manifest.": "update.error.invalidManifest",
  "The update manifest signature is invalid.": "update.error.signatureInvalid",
  "The update feed timed out.": "update.error.feedTimeout",
  "The update download failed verification.": "update.error.downloadVerification",
  "The update package is incomplete.": "update.error.incomplete",
  "The update download timed out.": "update.error.downloadTimeout",
  "No update is available.": "update.error.none",
  "The update is not ready yet.": "update.error.notReady",
  "The updated server did not start.": "update.error.serverStart",
  "The update package could not be extracted.": "update.error.extract",
};

export function updateErrorText(message: string | undefined, code?: string): string {
  const text = (message ?? "").trim();
  const byCode = code ? UPDATE_ERROR_KEYS[code] : undefined;
  if (byCode) {
    const status = /status (\d+)/.exec(text)?.[1] ?? "";
    return translateNow(byCode, { status });
  }
  const feed = /^The update feed responded with status (\d+)\.$/.exec(text);
  if (feed) return translateNow("update.error.feedStatus", { status: Number(feed[1]) });
  const download = /^The update download responded with status (\d+)\.$/.exec(text);
  if (download) return translateNow("update.error.downloadStatus", { status: Number(download[1]) });
  const byText = UPDATE_ERROR_TEXT_KEYS[text];
  if (byText) return translateNow(byText);
  return text;
}

const ROUTINE_TITLE_KEYS: Record<string, MessageKey> = {
  dreaming: "routines.builtin.dreaming",
  "journal-close": "routines.builtin.journalClose",
  "morning-briefing": "routines.builtin.morningBriefing",
  "urgent-notice": "routines.builtin.urgentNotice",
  "todo-review": "routines.builtin.todoReview",
};

export function routineTitleFor(
  routine: { name: string; titleCode?: string },
  fallback: string,
): string {
  const key = routine.titleCode ? ROUTINE_TITLE_KEYS[routine.titleCode] : undefined;
  if (key) return translateNow(key);
  return routineDisplayName(routine.name, fallback);
}

export function routineDisplayName(name: string, fallback: string): string {
  const trimmed = name.trim();
  if (!trimmed) return fallback;
  if (!trimmed.includes("_") && !/^[a-z]+(?:-[a-z]+)+$/.test(trimmed)) return trimmed;
  const words = trimmed.replace(/[_-]+/g, " ").trim();
  if (!words) return trimmed;
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}
