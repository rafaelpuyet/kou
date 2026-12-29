// The private configuration of one Antigravity run: only the harness's prompt and tools, nothing of the person's.
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomicSync } from "../../atomic.js";
import { privateFolder } from "./process.js";
import type { ToolServer } from "./tool-server.js";

export const AGENT = "kou";
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

let installationFile: string | undefined;
let installation: string | undefined;

export function keepInstallation(dataDir: string): void {
  installationFile = join(dataDir, "antigravity-installation-id");
  installation = undefined;
}

/** Every run belongs to the same installation instead of looking like a new computer. */
function installationId(): string {
  if (installation !== undefined) return installation;
  try {
    installation = installationFile === undefined ? undefined : readFileSync(installationFile, "utf8").trim();
  } catch { /* the first run creates it */ }
  if (installation !== undefined && UUID.test(installation)) return installation;
  installation = randomUUID();
  if (installationFile !== undefined) writeFileAtomicSync(installationFile, installation, 0o600);
  return installation;
}

export interface AntigravityHome {
  /** Its configuration and its record of the conversation. */
  home: string;
  /** An empty folder to work in. */
  work: string;
  remove: () => void;
}

export function createHome(system: string, tools?: { server: ToolServer; names: string[] }): AntigravityHome {
  const run = mkdtempSync(join(privateFolder("antigravity"), "run-"));
  const [home, work] = [join(run, "home"), join(run, "work")];
  const write = (folder: string, name: string, content: string): void => {
    mkdirSync(join(home, folder), { recursive: true });
    writeFileSync(join(home, folder, name), content, { mode: 0o600 });
  };
  mkdirSync(work);
  write("antigravity-cli", "installation_id", installationId());
  write(join("config", "agents"), `${AGENT}.md`, [
    "---", `name: ${AGENT}`, "description: Kou", "mainAgent: true", "subagent: false",
    "excludeDefaultComponents: true", "inheritMcp: true", "inheritCustomizations: false", "---",
    system.trim() === "" ? "Answer the user." : system, "",
  ].join("\n"));
  if (tools !== undefined) {
    write("config", "mcp_config.json", JSON.stringify({ mcpServers: { kou: {
      serverUrl: tools.server.url,
      headers: { Authorization: `Bearer ${tools.server.token}` },
      // An approval takes as long as the person needs.
      timeoutSeconds: -1,
      tools: Object.fromEntries(tools.names.map((name) => [name, { eager: true }])),
    } } }));
  }
  return {
    home, work,
    remove: () => { void rm(run, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined); },
  };
}
