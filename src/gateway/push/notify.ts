import {
  createCipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { writeFileAtomicSync } from "../../atomic.js";
import { dirname, join } from "node:path";

// FCM notifications without the relay being able to read them. The instance stores its private key
// P-256 and each phone's public key; the envelope is encrypted with ECDH + HKDF + AES-GCM and the
// relay only forwards it. The app decrypts with its private key, which never leaves the phone.

const INFO = "kou-notify-v1";
/** DER prefix of an uncompressed P-256 public key: the app sends only the 65 bytes. */
const SPKI_P256 = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex");
const DEFAULT_RELAY = "https://relay.kouagent.dev";
const MAX_BODY = 200;

interface DeviceNotify {
  deviceId: string;
  fcmToken: string;
  /** Uncompressed P-256 public key, base64url (65 bytes). */
  publicKey: string;
  relayDeviceId: string;
  updatedAt: number;
}

interface NotifyFile {
  privateJwk?: Record<string, unknown>;
  publicKey?: string;
  relay?: { id: string; secret: string };
  devices?: DeviceNotify[];
}

export interface NotifyLogger {
  info?: (message: string) => void;
  warn?: (message: string) => void;
}

/** The minimum of DeviceStore: know which device a token belongs to and which are still alive. */
export interface DeviceLookup {
  auth(token: string): { id: string } | null;
  activeIds?(): string[];
}

function b64url(value: Buffer): string {
  return value.toString("base64url");
}

function fromB64url(value: string): Buffer {
  return Buffer.from(value, "base64url");
}

/** An uncompressed P-256 key starts at 0x04 and is 65 bytes; the point must lie on the curve. */
function validPublicKey(value: unknown): string | null {
  if (typeof value !== "string" || value.length < 80) return null;
  const raw = fromB64url(value);
  if (raw.length !== 65 || raw[0] !== 4) return null;
  try {
    const key = publicFromRaw(raw);
    if (key.asymmetricKeyType !== "ec") return null;
  } catch {
    return null;
  }
  return b64url(raw);
}

function publicFromRaw(raw: Buffer) {
  return createPublicKey({ key: Buffer.concat([SPKI_P256, raw]), format: "der", type: "spki" });
}

function rawFromPublic(key: ReturnType<typeof createPublicKey>): Buffer {
  const der = key.export({ format: "der", type: "spki" }) as Buffer;
  return der.subarray(der.length - 65);
}

export class NotifyService {
  private file: NotifyFile = {};
  private privateKey?: ReturnType<typeof createPrivateKey>;
  private relayFailed = false;

  constructor(
    private readonly dataDir: string,
    private readonly devices: DeviceLookup,
    private readonly relayUrl = process.env.KOU_RELAY_URL ?? DEFAULT_RELAY,
    private readonly log: NotifyLogger = {},
    private readonly sessionName?: (id: string) => string | undefined,
  ) {
    this.load();
  }

  private get path(): string {
    return join(this.dataDir, "push", "notify.json");
  }

  private load(): void {
    try {
      this.file = JSON.parse(readFileSync(this.path, "utf8")) as NotifyFile;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.file = {};
    }
    if (this.file.privateJwk === undefined || this.file.publicKey === undefined) {
      const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      this.file.privateJwk = privateKey.export({ format: "jwk" }) as Record<string, unknown>;
      this.file.publicKey = b64url(rawFromPublic(publicKey));
      this.save();
    }
    this.privateKey = createPrivateKey({ key: this.file.privateJwk as never, format: "jwk" });
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileAtomicSync(this.path, JSON.stringify(this.file, null, 2), 0o600);
  }

  /** The key the app needs to verify that an envelope comes from this instance. */
  get publicKey(): string {
    return this.file.publicKey ?? "";
  }

  get relay(): string {
    return this.relayUrl;
  }

  /** The id by which the relay knows this instance. Empty until the first registration. */
  get relayId(): string {
    return this.file.relay?.id ?? "";
  }

  private async relayCall(path: string, init: RequestInit): Promise<Response> {
    const response = await fetch(`${this.relayUrl}${path}`, {
      ...init,
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) throw new Error(`relay ${response.status}`);
    return response;
  }

  /** An instance registers only once; the secret stays on disk and is not requested again. */
  private async ensureInstance(): Promise<{ id: string; secret: string }> {
    if (this.file.relay !== undefined) return this.file.relay;
    const response = await this.relayCall("/v1/instances", { method: "POST" });
    const body = (await response.json()) as { id?: unknown; secret?: unknown };
    if (typeof body.id !== "string" || typeof body.secret !== "string") {
      throw new Error("relay instance: unexpected response");
    }
    this.file.relay = { id: body.id, secret: body.secret };
    this.save();
    return this.file.relay;
  }

  /** The phone sends its FCM token and public key; it is stored and registered in the relay. */
  async register(token: string, fcmToken: string, publicKey: unknown): Promise<boolean> {
    const device = this.devices.auth(token);
    const key = validPublicKey(publicKey);
    if (device === null || key === null || fcmToken.trim() === "") return false;
    const instance = await this.ensureInstance();
    const existing = this.file.devices?.find((item) => item.deviceId === device.id);
    const relayDeviceId = existing?.relayDeviceId ?? randomUUID();
    await this.relayCall(`/v1/instances/${instance.id}/devices/${relayDeviceId}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${instance.secret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ token: fcmToken.trim(), publicKey: key }),
    });
    const next: DeviceNotify = {
      deviceId: device.id,
      fcmToken: fcmToken.trim(),
      publicKey: key,
      relayDeviceId,
      updatedAt: Date.now(),
    };
    const rest = (this.file.devices ?? []).filter((item) => item.deviceId !== device.id);
    this.file.devices = [...rest, next];
    this.save();
    this.relayFailed = false;
    return true;
  }

  private seal(recipient: string, plaintext: Buffer, ref: string): string {
    if (this.privateKey === undefined) throw new Error("no instance key");
    const shared = diffieHellman({ privateKey: this.privateKey, publicKey: publicFromRaw(fromB64url(recipient)) });
    const key = Buffer.from(hkdfSync("sha256", shared, Buffer.from(ref), Buffer.from(INFO), 32));
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(`${INFO}:${ref}`));
    const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return b64url(Buffer.concat([iv, body, cipher.getAuthTag()]));
  }

  private async dropFromRelay(devices: DeviceNotify[]): Promise<void> {
    const instance = this.file.relay;
    if (instance === undefined || devices.length === 0) return;
    await Promise.allSettled(
      devices.map((device) =>
        this.relayCall(`/v1/instances/${instance.id}/devices/${device.relayDeviceId}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${instance.secret}` },
        }),
      ),
    );
  }

  /** Forget a device right away (revoked) and best-effort remove it from the relay. */
  async unregister(deviceId: string): Promise<void> {
    const all = this.file.devices ?? [];
    const target = all.find((device) => device.deviceId === deviceId);
    if (target === undefined) return;
    this.file.devices = all.filter((device) => device.deviceId !== deviceId);
    this.save();
    await this.dropFromRelay([target]);
  }

  /** Notifies all registered phones. A relay failure does not break the turn. */
  async notify(
    text: string,
    eventId: number,
    kind = "message",
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    const all = this.file.devices ?? [];
    if (all.length === 0) return;
    // A revoked phone receives nothing: it is also deleted from the relay so it does not fill its cap.
    const active = new Set(this.devices.activeIds?.() ?? all.map((device) => device.deviceId));
    const targets = all.filter((device) => active.has(device.deviceId));
    const dropped = all.filter((device) => !active.has(device.deviceId));
    if (dropped.length > 0) {
      this.file.devices = targets;
      this.save();
      await this.dropFromRelay(dropped);
    }
    if (targets.length === 0) return;
    const body = text.replace(/\s+/g, " ").trim().slice(0, MAX_BODY);
    if (body === "") return;
    try {
      const instance = await this.ensureInstance();
      const sessionId = typeof extra["sessionId"] === "string" ? extra["sessionId"] : undefined;
      let sessionName: string | undefined;
      try {
        sessionName = sessionId === undefined ? undefined : this.sessionName?.(sessionId)?.trim();
      } catch {
        sessionName = undefined;
      }
      const plaintext = Buffer.from(
        JSON.stringify({
          title: "kou",
          body,
          kind,
          eventId,
          at: Date.now(),
          ...(sessionName ? { sessionName } : {}),
          ...extra,
        }),
      );
      const sends = await Promise.allSettled(
        targets.map(async (device) => {
          const ref = randomUUID();
          const box = this.seal(device.publicKey, plaintext, ref);
          await this.relayCall(`/v1/instances/${instance.id}/wake`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${instance.secret}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ ref, box, deviceIds: [device.relayDeviceId] }),
          });
        }),
      );
      if (sends.some((result) => result.status === "rejected")) throw new Error("relay notify failed");
      this.relayFailed = false;
    } catch (error) {
      if (!this.relayFailed) {
        this.relayFailed = true;
        this.log.warn?.(`[notify] relay: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}
