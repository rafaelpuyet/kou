// Bridge between the server and the Windows desktop host that owns the update. The desktop
// app publishes its update status and polls for requests; the server only relays them so the
// Android button can update a desktop instance the same way it updates Linux or Docker.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { UpdateStatusSchema, type UpdateStatus } from "@kou/protocol";
import { writeFileAtomicSync } from "../atomic.js";
import { PRODUCT_VERSION } from "../version.js";

export interface DesktopBridgeUpdate {
  status: (force?: boolean) => Promise<UpdateStatus>;
  apply: () => Promise<UpdateStatus>;
}

export function createDesktopBridgeUpdate(dataDir: string, isBusy: () => boolean = () => false): DesktopBridgeUpdate {
  const dir = join(dataDir, "update");
  const statusFile = join(dir, "status.json");
  const requestFile = join(dir, "request.json");
  const idle = (): UpdateStatus => ({
    current: PRODUCT_VERSION,
    latest: null,
    available: false,
    canUpdate: false,
    state: "idle",
  });
  const readStatus = (): UpdateStatus => {
    try {
      const parsed = UpdateStatusSchema.safeParse(JSON.parse(readFileSync(statusFile, "utf8")));
      if (parsed.success) return parsed.data;
    } catch {
      // No status published yet.
    }
    return idle();
  };
  return {
    status: async () => ({ ...readStatus(), busy: isBusy() }),
    apply: async () => {
      const status = readStatus();
      if (!status.available) throw new Error("No update is available.");
      mkdirSync(dir, { recursive: true });
      writeFileAtomicSync(requestFile, JSON.stringify({ at: Date.now() }));
      return { ...status, state: "applying" };
    },
  };
}
