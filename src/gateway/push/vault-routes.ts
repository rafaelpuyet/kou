import type { IncomingMessage, ServerResponse } from "node:http";
import { json, readBody } from "./http.js";
import type { PushChannelContext } from "./context.js";
import {
  VaultError,
  addCredential,
  changePin,
  createPin,
  lockVault,
  openVault,
  removeCredential,
  requireVaultUnlocked,
  unlockVault,
  vaultStatus,
} from "../../vault/store.js";
import { autoSummary, setAuto } from "../../vault/auto.js";
import { lastDigits } from "../../vault/use.js";
import { normalizeCardInput, normalizeLoginInput } from "../../vault/validate.js";

export function vaultDir(ctx: PushChannelContext): string | undefined {
  return ctx.opts.dataDir;
}

export async function vaultBody(ctx: PushChannelContext, req: IncomingMessage, res: ServerResponse): Promise<Record<string, unknown> | undefined> {
  let body: unknown;
  try {
    body = JSON.parse((await readBody(req)) || "{}");
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    json(res, 400, { error: "Invalid JSON" });
    return undefined;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    json(res, 400, { error: "Expected a JSON object" });
    return undefined;
  }
  return body as Record<string, unknown>;
}

export async function vaultRoute(ctx: PushChannelContext, req: IncomingMessage, res: ServerResponse, method: string, pathname: string): Promise<boolean> {
  if (pathname !== "/vault" && !pathname.startsWith("/vault/")) return false;
  const dir = vaultDir(ctx, );
  if (dir === undefined) return false;
  try {
    if (method === "GET" && pathname === "/vault/status") {
      json(res, 200, await vaultStatus(dir));
      return true;
    }
    if (method === "POST" && pathname === "/vault/lock") {
      await readBody(req);
      lockVault(dir);
      json(res, 200, await vaultStatus(dir));
      return true;
    }
    if (method === "POST" && pathname === "/vault/unlock") {
      const body = await vaultBody(ctx, req, res);
      if (body === undefined) return true;
      json(res, 200, await unlockVault(dir, body["pin"] as string));
      return true;
    }
    if (method === "POST" && pathname === "/vault/pin") {
      const body = await vaultBody(ctx, req, res);
      if (body === undefined) return true;
      json(res, 200, await createPin(dir, body["pin"] as string));
      return true;
    }
    if (method === "POST" && pathname === "/vault/pin/change") {
      const body = await vaultBody(ctx, req, res);
      if (body === undefined) return true;
      json(res, 200, await changePin(dir, body["currentPin"] as string, body["newPin"] as string));
      return true;
    }
    if (method === "GET" && pathname === "/vault/credentials") {
      await requireVaultUnlocked(dir);
      json(res, 200, {
        credentials: (await openVault(dir)).map((c) => ({
          id: c.id,
          title: c.title,
          type: c.type,
          ...(c.type === "card" ? { last4: lastDigits(c.number) } : {}),
          ...(c.auto !== undefined ? { auto: autoSummary(c.auto) } : {}),
        })),
      });
      return true;
    }
    if (method === "POST" && pathname === "/vault/credentials") {
      const body = await vaultBody(ctx, req, res);
      if (body === undefined) return true;
      await requireVaultUnlocked(dir);
      const kind = body["type"];
      const input =
        kind === "login"
          ? normalizeLoginInput(body)
          : kind === "card"
            ? normalizeCardInput(body)
            : (() => {
                throw new VaultError(400, "invalid_type", "type must be login or card");
              })();
      json(res, 200, await addCredential(dir, input));
      return true;
    }
    if (method === "POST" && pathname === "/vault/credentials/auto") {
      const body = await vaultBody(ctx, req, res);
      if (body === undefined) return true;
      const { id, auto } = body;
      if (typeof id !== "string" || auto === undefined) throw new VaultError(400, "invalid_field", "id and auto are required");
      await setAuto(dir, id, auto, body["pin"]);
      json(res, 200, { ok: true });
      return true;
    }
    if (method === "POST" && pathname === "/vault/credentials/remove") {
      const body = await vaultBody(ctx, req, res);
      if (body === undefined) return true;
      const id = typeof body["id"] === "string" ? body["id"].trim() : "";
      if (id === "") throw new VaultError(400, "invalid_field", "id is required");
      await requireVaultUnlocked(dir);
      if (!(await removeCredential(dir, id))) {
        json(res, 404, { error: "credential not found" });
        return true;
      }
      json(res, 200, { ok: true });
      return true;
    }
    return false;
  } catch (err) {
    if (!(err instanceof VaultError)) throw err;
    if (err.retryAfterSeconds !== undefined) {
      res.setHeader("retry-after", String(err.retryAfterSeconds));
    }
    json(res, err.status, {
      error: err.message,
      code: err.code,
      ...(err.retryAfterSeconds !== undefined ? { retryAfterSeconds: err.retryAfterSeconds } : {}),
      ...(err.lockoutUntil !== undefined ? { lockoutUntil: err.lockoutUntil } : {}),
    });
    return true;
  }
}

