import type { CallDevice } from "../../lib/call";

export async function listMicrophones(): Promise<CallDevice[] | null> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices) return null;
  if (typeof navigator.mediaDevices.enumerateDevices !== "function") return null;
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    const seen = new Set<string>();
    const devices: CallDevice[] = [];
    for (const device of all) {
      if (device.kind !== "audioinput" || !device.deviceId) continue;
      const id = device.deviceId === "default" ? "" : device.deviceId;
      if (seen.has(id)) continue;
      seen.add(id);
      devices.push({ id, label: device.label });
    }
    return devices;
  } catch {
    // The selector stays hidden when enumeration is unavailable.
    return null;
  }
}
