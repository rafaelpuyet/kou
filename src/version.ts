import { readFileSync } from "node:fs";

/** Product version: the single version shared by the desktop app, the Linux server and Docker. */
function readProductVersion(): string {
  try {
    const raw = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      version?: unknown;
    };
    return typeof raw.version === "string" && raw.version.trim() !== "" ? raw.version.trim() : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export const PRODUCT_VERSION = readProductVersion();
