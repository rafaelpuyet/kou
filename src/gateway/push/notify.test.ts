import assert from "node:assert/strict";
import {
  createDecipheriv,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
} from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { NotifyService } from "./notify.js";

const INFO = "kou-notify-v1";
const P256_SPKI = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex");

interface Captured {
  method: string;
  path: string;
  body: Record<string, unknown>;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (chunk) => (data += String(chunk)));
    req.on("end", () => resolve(data));
  });
}

function newPhone(): { raw: string; privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"] } {
  const phone = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const raw = (phone.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-65).toString("base64url");
  return { raw, privateKey: phone.privateKey };
}

describe("encrypted notifications", () => {
  const seen: Captured[] = [];
  let relay = "";
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const body = await readBody(req);
    seen.push({ method: req.method ?? "", path: req.url ?? "", body: body === "" ? {} : JSON.parse(body) });
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/instances") {
      res.end(JSON.stringify({ id: "instance-1", secret: "secret-1" }));
      return;
    }
    res.end(JSON.stringify({ ok: true }));
  });

  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no relay port");
    relay = `http://127.0.0.1:${address.port}`;
  });

  after(() => server.close());

  it("registers the phone and sends an envelope only it can open", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kou-notify-"));
    const phone = newPhone();
    const service = new NotifyService(dir, { auth: (token) => (token === "device-token" ? { id: "device-1" } : null) }, relay);

    assert.equal(await service.register("device-token", "fcm-1", phone.raw), true);
    const instance = seen[0];
    const device = seen[1];
    assert.equal(instance?.path, "/v1/instances");
    assert.equal(device?.method, "PUT");
    assert.equal(device?.body.token, "fcm-1");
    const relayDeviceId = String(device?.path.split("/").at(-1));

    await service.notify("Hola, esto es una prueba", 7);
    const wake = seen.at(-1);
    assert.equal(wake?.path, "/v1/instances/instance-1/wake");
    assert.deepEqual(wake?.body.deviceIds, [relayDeviceId]);

    const ref = String(wake?.body.ref);
    const box = Buffer.from(String(wake?.body.box), "base64url");
    const shared = diffieHellman({
      privateKey: phone.privateKey,
      publicKey: createPublicKey({
        key: Buffer.concat([P256_SPKI, Buffer.from(service.publicKey, "base64url")]),
        format: "der",
        type: "spki",
      }),
    });
    const key = Buffer.from(hkdfSync("sha256", shared, Buffer.from(ref), Buffer.from(INFO), 32));
    const decipher = createDecipheriv("aes-256-gcm", key, box.subarray(0, 12));
    decipher.setAAD(Buffer.from(`${INFO}:${ref}`));
    decipher.setAuthTag(box.subarray(box.length - 16));
    const plain = Buffer.concat([decipher.update(box.subarray(12, box.length - 16)), decipher.final()]);
    const payload = JSON.parse(plain.toString("utf8")) as { body: string; title: string; eventId: number };
    assert.equal(payload.body, "Hola, esto es una prueba");
    assert.equal(payload.title, "kou");
    assert.equal(payload.eventId, 7);
  });

  it("forgets a revoked or unregistered phone, deletes it from the relay and rejects a non-P-256 key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kou-notify-revocado-"));
    const phone = newPhone();
    const first = new NotifyService(dir, { auth: () => ({ id: "device-1" }) }, relay);
    assert.equal(await first.register("device-token", "fcm-1", phone.raw), true);
    const relayDeviceId = String(seen.at(-1)?.path.split("/").at(-1));

    const after = new NotifyService(dir, { auth: () => null, activeIds: () => [] }, relay);
    await after.notify("no debería salir", 9);
    const removal = seen.find((entry) => entry.method === "DELETE");
    assert.equal(removal?.path, `/v1/instances/instance-1/devices/${relayDeviceId}`);

    const unregisterDir = mkdtempSync(join(tmpdir(), "kou-notify-unregister-"));
    const unregistering = new NotifyService(unregisterDir, { auth: () => ({ id: "device-1" }) }, relay);
    assert.equal(await unregistering.register("device-token", "fcm-1", phone.raw), true);
    const unregisterRelayId = String(seen.at(-1)?.path.split("/").at(-1));
    const before = seen.length;
    await unregistering.unregister("device-1");
    const unregisterRemoval = seen.slice(before).find((entry) => entry.method === "DELETE");
    assert.equal(unregisterRemoval?.path, `/v1/instances/instance-1/devices/${unregisterRelayId}`);
    await unregistering.notify("no debería salir", 10);
    assert.equal(seen.slice(before).filter((entry) => entry.path.endsWith("/wake")).length, 0, "an unregistered device is not woken again");
    await unregistering.unregister("missing-device");

    const bad = new NotifyService(mkdtempSync(join(tmpdir(), "kou-notify-mala-")), { auth: () => ({ id: "device-1" }) }, relay);
    assert.equal(await bad.register("device-token", "fcm-1", "not-a-key"), false);
  });
});
