// Which official clients the person lets Kou use, and the only way to reach their models.
import { join } from "node:path";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { writeFileAtomicSync } from "../../atomic.js";
import { readJsonObject, readJsonObjectToUpdate } from "../../storage/json-object.js";
import { keepInstallation } from "./antigravity-home.js";
import { nativeError, type NativeClient, type NativeClientId, type NativeLimits, type NativeModel, type NativeSession, type NativeStatus } from "./client.js";
import { nativeModel } from "./model.js";
import { officialClient } from "./registry.js";

export interface ClientSettings {
  enabled: boolean;
}

const QUERY_TIMEOUT_MS = 10_000;
const STATUS_TTL_MS = 15_000;
const MODELS_TTL_MS = 60_000;
const LIMITS_TTL_MS = 60_000;

const pathOf = (dataDir: string): string => join(dataDir, "official-clients.json");

let stored: Record<string, unknown> = {};

const recordOf = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function loadClientSettings(dataDir: string): void {
  stored = readJsonObject(pathOf(dataDir)) ?? {};
  keepInstallation(dataDir);
}

export function clientSettings(id: NativeClientId): ClientSettings {
  const saved = recordOf(Object.hasOwn(stored, id) ? stored[id] : undefined);
  return { enabled: saved["enabled"] === true };
}

export function saveClientSettings(dataDir: string, id: NativeClientId, patch: Partial<ClientSettings>): void {
  const file = readJsonObjectToUpdate(pathOf(dataDir));
  const next = { ...file, [id]: { ...recordOf(file[id]), ...patch } };
  writeFileAtomicSync(pathOf(dataDir), `${JSON.stringify(next, null, 2)}\n`, 0o600);
  stored = next;
  if (patch.enabled === false) closeClients(id);
}

/** The client a provider name stands for, once the person has decided on it. */
export function chosenClient(provider: string | undefined): NativeClient | undefined {
  return provider !== undefined && Object.hasOwn(stored, provider) ? officialClient(provider) : undefined;
}

export function clientDisabled(client: NativeClient): string | undefined {
  return clientSettings(client.id).enabled ? undefined : `${client.label} is turned off in this installation`;
}

const live = new Map<NativeSession, NativeClientId>();

/** Ends what is running in the clients: one that was turned off, or all of them at shutdown. */
export function closeClients(id?: NativeClientId): void {
  for (const [session, owner] of live) if (id === undefined || id === owner) session.close();
}

/** A model of the client. Permission is checked when it is used: it may change with the run open. */
export function clientModel(client: NativeClient, modelId: string): LanguageModelV4 {
  return nativeModel({
    ...client,
    start(request) {
      const refused = clientDisabled(client);
      if (refused !== undefined) throw nativeError(client.id, "not-allowed", refused);
      const session = client.start(request);
      const { resume, interrupt } = session;
      const tracked: NativeSession = {
        read: () => session.read(),
        answer: (results) => session.answer(results),
        ...(resume === undefined ? {} : { resume: (messages, results) => clientDisabled(client) === undefined && resume.call(session, messages, results) }),
        ...(interrupt === undefined ? {} : { interrupt: () => interrupt.call(session) }),
        close: () => { live.delete(tracked); session.close(); },
      };
      live.set(tracked, client.id);
      return tracked;
    },
  }, modelId);
}

const answers = new WeakMap<NativeClient, Map<string, { at: number; value: Promise<unknown> }>>();

/** One question to the client at a time, with bounded patience; a failure is not remembered. */
function ask<T>(client: NativeClient, what: string, ttl: number, query: () => Promise<T>): Promise<T> {
  const known = answers.get(client) ?? new Map<string, { at: number; value: Promise<unknown> }>();
  answers.set(client, known);
  const last = known.get(what);
  if (last !== undefined && Date.now() - last.at < ttl) return last.value as Promise<T>;
  let timer: NodeJS.Timeout | undefined;
  const value = Promise.race([
    query(),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${client.label} did not answer in time`)), QUERY_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
  known.set(what, { at: Date.now(), value });
  value.catch(() => { if (known.get(what)?.value === value) known.delete(what); });
  return value;
}

export function clientStatus(client: NativeClient, fresh = false): Promise<NativeStatus> {
  return ask(client, "status", fresh ? 0 : STATUS_TTL_MS, () => client.status())
    .catch(() => ({ installed: false, signedIn: false }));
}

/** Undefined when the client could not say. */
export function clientLimits(client: NativeClient): Promise<NativeLimits | undefined> {
  return ask(client, "limits", LIMITS_TTL_MS, () => client.limits()).catch(() => undefined);
}

/** Undefined when the client could not say. */
export function clientModels(client: NativeClient): Promise<NativeModel[] | undefined> {
  return ask(client, "models", MODELS_TTL_MS, () => client.models()).catch(() => undefined);
}
