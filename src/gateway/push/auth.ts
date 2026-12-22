import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type { IncomingMessage } from "node:http";
import type { PushChannelContext } from "./context.js";

export function loadInstanceId(file: string): string {
  try {
    const raw = JSON.parse(readFileSync(file, "utf-8")) as { instanceId?: unknown };
    if (typeof raw.instanceId === "string" && raw.instanceId.trim() !== "") return raw.instanceId;
  } catch {
    // missing or corrupt: regenerate below
  }
  const instanceId = randomUUID();
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(tmp, JSON.stringify({ instanceId }, null, 2), { mode: 0o600 });
    renameSync(tmp, file);
  } catch {
    rmSync(tmp, { force: true });
  }
  return instanceId;
}

export function issueTicket(ctx: PushChannelContext, token: string, scope: string): string {
  const now = Date.now();
  for (const [key, value] of ctx.tickets) if (value.expiresAt <= now) ctx.tickets.delete(key);
  const ticket = randomBytes(24).toString("base64url");
  ctx.tickets.set(ticket, { token, expiresAt: now + 60_000, scope });
  return ticket;
}

export function consumeTicket(ctx: PushChannelContext, ticket: string, scope: string): string | null {
  const entry = ctx.tickets.get(ticket);
  if (entry === undefined || entry.expiresAt <= Date.now() || entry.scope !== scope) return null;
  ctx.tickets.delete(ticket);
  return entry.token;
}

export function peekTicket(ctx: PushChannelContext, ticket: string, scope: string): string | null {
  const entry = ctx.tickets.get(ticket);
  if (entry === undefined || entry.expiresAt <= Date.now() || entry.scope !== scope) return null;
  return entry.token;
}

export function bearer(_ctx: PushChannelContext, req: IncomingMessage): string {
  const header = req.headers.authorization ?? "";
  return header.startsWith("Bearer ") ? header.slice(7).trim() : "";
}

export function authorize(ctx: PushChannelContext, req: IncomingMessage): boolean {
  return ctx.devices.auth(bearer(ctx, req)) !== null;
}

export function isHostAdminToken(ctx: PushChannelContext, value: string | string[] | undefined): boolean {
  if (ctx.hostToken === undefined || typeof value !== "string") return false;
  const given = Buffer.from(value.trim(), "utf8");
  const expected = Buffer.from(ctx.hostToken, "utf8");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function authorizeViewMedia(ctx: PushChannelContext, req: IncomingMessage, query: URLSearchParams): boolean {
  const header = bearer(ctx, req);
  if (header !== "" && ctx.devices.auth(header) !== null) return true;
  const ticket = (query.get("ticket") ?? "").trim();
  if (ticket !== "") {
    const token = peekTicket(ctx, ticket, "view-media");
    return token !== null && ctx.devices.auth(token) !== null;
  }
  const legacy = (query.get("token") ?? "").trim();
  return legacy !== "" && ctx.devices.auth(legacy) !== null;
}

