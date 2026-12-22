// Credential tool: the agent lists and fills credentials without ever seeing a secret.
// Every fill stops at a human approval before anything is injected.
import { tool, zodSchema } from "ai";
import type { Tool } from "ai";
import { z } from "zod";
import { detectFields } from "../vault/detector.js";
import { injectCredential, valueForField } from "../vault/inject.js";
import { applyProtection } from "../vault/protection.js";
import { extractBaseDomain, getCredential, loadVault, vaultLockedMessage } from "../vault/store.js";
import type { StoredCredential } from "../vault/types.js";
import { browserRunKey } from "./browser/browser.js";
import { gated } from "./context/context.js";
import type { ToolContext } from "./context/context.js";
import type { BrowserSession } from "./browser/browser.js";

const VaultAction = z.enum(["list", "fill"]);

/** The browser session exposes the live page URL without reading its text. */
async function currentPageUrl(ctx: ToolContext, session: BrowserSession): Promise<string> {
  return session.currentUrl(browserRunKey(ctx.agentId));
}

function publicView(credential: StoredCredential): Record<string, string> {
  // Only the identity crosses the tool boundary: domain and expiry are sealed at rest.
  return { id: credential.id, title: credential.title, type: credential.type };
}

export function createVaultTool(ctx: ToolContext, session: BrowserSession): Tool {
  return tool({
    description:
      "Uses saved credentials without exposing them. `list` shows what is available " +
      "(title and type). `fill` injects a credential into the current page after " +
      "checking the page domain matches the credential; every fill requires manual approval. " +
      "Credentials are domain-matched: a login or card is only injected on its " +
      "authorized domain (anti-phishing). The real values never enter the conversation.",
    inputSchema: zodSchema(
      z.object({
        action: VaultAction,
        credentialId: z.string().optional().describe("Credential id from `list` (required for 'fill')"),
      }),
    ),
    execute: async (input: { action: "list" | "fill"; credentialId?: string }) =>
      input.action === "list"
        ? gated("vault", ctx, { action: "list" }, async () => {
            const locked = await vaultLockedMessage(ctx.dataDir);
            if (locked !== null) return { error: locked };
            const stored = await loadVault(ctx.dataDir);
            return { credentials: stored.map(publicView) };
          })
        : await fill(ctx, session, input.credentialId),
  });
}

/** Detect → protect → inject: only counts cross the tool boundary. */
async function injectIntoPage(ctx: ToolContext, session: BrowserSession, credentialId: string): Promise<unknown> {
  const credential = await getCredential(ctx.dataDir, credentialId);
  if (credential === null) return { error: `credential not found: ${credentialId}` };
  const page = await session.getPage(browserRunKey(ctx.agentId));
  const fields = await detectFields(page, ctx.classifyFields, credential.type);
  if (fields.length === 0) return { error: "no credential fields detected on this page" };
  await applyProtection(page, fields);
  const values = fields.flatMap((field) => {
    const value = valueForField(credential, field);
    return value === null ? [] : [{ value, fieldType: field.fieldType }];
  });
  const result = await injectCredential(page, credential, fields);
  session.registerProtection(fields, result.fieldsInjected > 0 ? values : [], page, extractBaseDomain(credential.domain));
  return {
    status: "filled",
    fieldsInjected: result.fieldsInjected,
    fieldsTotal: result.fieldsTotal,
    protectionActive: true,
  };
}

/** A mismatch never names the stored domain: only the public page domain may cross the boundary. */
function domainMismatch(currentUrl: string, allowedDomain: string): string | null {
  const allowed = extractBaseDomain(allowedDomain);
  if (allowed === "") return "credential has no authorized domain; remove it and add it again";
  const current = extractBaseDomain(currentUrl);
  if (current === "" || current !== allowed) {
    return `domain mismatch: credential is not authorized for ${current === "" ? "this page" : current}`;
  }
  return null;
}

async function fill(ctx: ToolContext, session: BrowserSession, rawId: string | undefined): Promise<unknown> {
  const id = (rawId ?? "").trim();
  if (id === "") throw new Error("vault 'fill' requires credentialId");
  const stored = (await loadVault(ctx.dataDir)).find((c) => c.id === id);
  if (stored === undefined) return { error: `credential not found: ${id}` };
  // When the vault is locked the approval still goes out: the app asks for the PIN there,
  // unlocks the vault, and only then can the fill run (or fail clearly if still locked).
  const lockedBefore = await vaultLockedMessage(ctx.dataDir);
  if (lockedBefore === null) {
    const credential = await getCredential(ctx.dataDir, id);
    if (credential === null || credential.type !== stored.type) {
      return { error: `credential not found: ${id}` };
    }
    const mismatch = domainMismatch(await currentPageUrl(ctx, session), credential.domain);
    if (mismatch !== null) return { error: mismatch };
  }
  const args =
    stored.type === "card"
      ? { action: "fill", type: "card", credentialId: id, requiresDeviceSignature: true }
      : { action: "fill", type: "login", credentialId: id };
  return gated("vault", ctx, args, async () => {
    const locked = await vaultLockedMessage(ctx.dataDir);
    if (locked !== null) return { error: locked };
    // The domain is sealed at rest: unseal it so the anti-phishing check runs on plaintext.
    const credential = await getCredential(ctx.dataDir, id);
    if (credential === null || credential.type !== stored.type) {
      return { error: `credential not found: ${id}` };
    }
    const mismatch = domainMismatch(await currentPageUrl(ctx, session), credential.domain);
    if (mismatch !== null) return { error: mismatch };
    return injectIntoPage(ctx, session, id);
  });
}
