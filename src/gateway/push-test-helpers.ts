import {
  createDecipheriv,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
} from "node:crypto";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { applySettings, readSettings, type SettingsDeps } from "../app/settings/settings.js";
import { DeviceStore } from "./push/devices.js";
import { EventQueue } from "./push/queue.js";
import { PushChannel, type PushOptions } from "./push/channel.js";

export const silent = { log(_: string): void {} };

export interface Rig {
  channel: PushChannel;
  base: string;
  token: string;
  close: () => void;
}

export async function rig(
  dir: string,
  opts: {
    approvalTimeout?: number;
    dataDir?: string;
    sessionName?: PushOptions["sessionName"];
    transcribe?: (audio: Uint8Array, name: string) => Promise<string | null>;
    publicKey?: string;
    publicUrl?: string;
    openTunnel?: boolean;
    runTunnel?: PushOptions["runTunnel"];
    relayUrl?: string;
    mcp?: PushOptions["mcp"];
    settings?: PushOptions["settings"];
    permissions?: PushOptions["permissions"];
    modelProfiles?: PushOptions["modelProfiles"];
    catalog?: PushOptions["catalog"];
    providers?: PushOptions["providers"];
    setup?: PushOptions["setup"];
    decisionModel?: PushOptions["decisionModel"];
    usage?: PushOptions["usage"];
    resolveSession?: PushOptions["resolveSession"];
    subagents?: PushOptions["subagents"];
    designer?: PushOptions["designer"];
  } = {},
): Promise<Rig> {
  const channel = new PushChannel({
    port: 0,
    host: "127.0.0.1",
    devices: new DeviceStore(dir),
    queue: new EventQueue(join(dir, "queue.json")),
    printPairing: false,
    ...(opts.dataDir !== undefined ? { dataDir: opts.dataDir } : {}),
    ...(opts.sessionName !== undefined ? { sessionName: opts.sessionName } : {}),
    ...(opts.approvalTimeout !== undefined ? { approvalTimeout: opts.approvalTimeout } : {}),
    ...(opts.transcribe !== undefined ? { transcribe: opts.transcribe } : {}),
    ...(opts.publicUrl !== undefined ? { publicUrl: opts.publicUrl } : {}),
    ...(opts.openTunnel !== undefined ? { openTunnel: opts.openTunnel } : {}),
    ...(opts.runTunnel !== undefined ? { runTunnel: opts.runTunnel } : {}),
    ...(opts.relayUrl !== undefined ? { relayUrl: opts.relayUrl } : {}),
    ...(opts.mcp !== undefined ? { mcp: opts.mcp } : {}),
    ...(opts.settings !== undefined ? { settings: opts.settings } : {}),
    ...(opts.permissions !== undefined ? { permissions: opts.permissions } : {}),
    ...(opts.modelProfiles !== undefined ? { modelProfiles: opts.modelProfiles } : {}),
    ...(opts.catalog !== undefined ? { catalog: opts.catalog } : {}),
    ...(opts.providers !== undefined ? { providers: opts.providers } : {}),
    ...(opts.setup !== undefined ? { setup: opts.setup } : {}),
    ...(opts.decisionModel !== undefined ? { decisionModel: opts.decisionModel } : {}),
    ...(opts.usage !== undefined ? { usage: opts.usage } : {}),
    ...(opts.resolveSession !== undefined ? { resolveSession: opts.resolveSession } : {}),
    ...(opts.designer !== undefined ? { designer: opts.designer } : {}),
    ...(opts.subagents !== undefined ? { subagents: opts.subagents } : {}),
  });
  await channel.listen();
  const code = channel.store.newPairCode();
  const base = `http://127.0.0.1:${channel.port}`;
  const res = await fetch(`${base}/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, name: "Pixel 8", ...(opts.publicKey !== undefined ? { publicKey: opts.publicKey } : {}) }),
  });
  const paired = (await res.json()) as { token: string };
  return { channel, base, token: paired.token, close: () => channel.stop() };
}

export const auth = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });

export function deviceKey(): { raw: string; privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"] } {
  const pair = generateKeyPairSync("ed25519");
  const raw = pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
  return { raw, privateKey: pair.privateKey };
}

export async function post(base: string, path: string, body: unknown, token?: string): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token !== undefined ? auth(token) : {}) },
    body: JSON.stringify(body),
  });
}

const NOTIFY_INFO = "kou-notify-v1";
const NOTIFY_SPKI = Buffer.from(
  "3059301306072a8648ce3d020106082a8648ce3d030107034200",
  "hex",
);

interface RelayHit {
  method: string;
  path: string;
  body: Record<string, unknown>;
}

export async function relayStub(): Promise<{ url: string; hits: RelayHit[]; close: () => void }> {
  const hits: RelayHit[] = [];
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    hits.push({
      method: req.method ?? "",
      path: req.url ?? "",
      body: raw === "" ? {} : (JSON.parse(raw) as Record<string, unknown>),
    });
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/instances") {
      res.end(JSON.stringify({ id: "instance-1", secret: "secret-1" }));
    } else {
      res.end(JSON.stringify({ ok: true }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no relay port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    hits,
    close: () => server.close(),
  };
}

function decryptWake(
  hit: RelayHit,
  privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"],
  instanceKey: string,
): Record<string, unknown> {
  const ref = String(hit.body["ref"]);
  const box = Buffer.from(String(hit.body["box"]), "base64url");
  const shared = diffieHellman({
    privateKey,
    publicKey: createPublicKey({
      key: Buffer.concat([NOTIFY_SPKI, Buffer.from(instanceKey, "base64url")]),
      format: "der",
      type: "spki",
    }),
  });
  const key = Buffer.from(hkdfSync("sha256", shared, Buffer.from(ref), Buffer.from(NOTIFY_INFO), 32));
  const decipher = createDecipheriv("aes-256-gcm", key, box.subarray(0, 12));
  decipher.setAAD(Buffer.from(`${NOTIFY_INFO}:${ref}`));
  decipher.setAuthTag(box.subarray(box.length - 16));
  const plain = Buffer.concat([decipher.update(box.subarray(12, box.length - 16)), decipher.final()]);
  return JSON.parse(plain.toString("utf8")) as Record<string, unknown>;
}

export async function enableNotifications(
  r: Rig,
  relay: { url: string; hits: RelayHit[] },
): Promise<{
  wakes: () => RelayHit[];
  payloads: () => Array<Record<string, unknown>>;
}> {
  const phone = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const raw = (phone.publicKey.export({ format: "der", type: "spki" }) as Buffer)
    .subarray(-65)
    .toString("base64url");
  const registered = await post(r.base, "/notify", { token: "fcm-1", key: raw }, r.token);
  assert.equal(registered.status, 200);
  const body = (await registered.json()) as { publicKey: string; instanceId: string };
  assert.ok(body.publicKey.length > 0);
  const wakes = (): RelayHit[] =>
    relay.hits.filter((hit) => hit.method === "POST" && hit.path.endsWith("/wake"));
  return {
    wakes,
    payloads: () => wakes().map((hit) => decryptWake(hit, phone.privateKey, body.publicKey)),
  };
}

export function providerSettings(_dataDir: string): NonNullable<PushOptions["settings"]> {
  let threshold = 0.8;
  const deps: SettingsDeps = {
    voice: () => ({
      provider: "phonon",
      voice: "Noa",
      language: "es",
      speed: 1.0,
      providers: {},
      openai: { baseUrl: "", apiKey: "", model: "", voice: "alloy", format: "mp3" },
    }),
    stt: () => ({}),
    compactionThreshold: () => threshold,
    env: {},
    setVoice: () => undefined,
    setStt: () => undefined,
    setCompactionThreshold: (value) => {
      threshold = value;
    },
  };
  return {
    read: () => readSettings(deps),
    apply: (patch: unknown) => applySettings(patch, deps),
  };
}
