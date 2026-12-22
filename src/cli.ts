import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import qrcodeTerminal from "qrcode-terminal";
import { writeFileAtomicSync } from "./atomic.js";
import { readRawConfigSync } from "./app/config.js";
import { loadConfig } from "./config/index.js";
import { DeviceStore, hostAdminTokenPath } from "./gateway/push/devices.js";
import { remoteAccessEnabled } from "./gateway/push/tunnel.js";

// The agent and the person share the same commands. No endpoint: `mcp restart`
// touches a file the process watches, so it works the same on Windows, Linux and Docker.

const USAGE = `kou pair
kou update [--check]
kou devices list
kou devices revoke <id>
kou mcp list
kou mcp add <name> --command <program> [--args "a b"] [--env KEY=value ...]
kou mcp add <name> --url <url>
kou mcp remove <name>
kou mcp restart`;

export interface PairOptions {
  publicUrl?: string;
  openTunnel?: boolean;
  port?: number;
  fetchImpl?: typeof fetch;
}

interface Manifest {
  [key: string]: unknown;
}

function manifestPath(dataDir: string): string {
  return join(dataDir, "mcp.json");
}

function readManifest(dataDir: string): { root: Manifest; key: string; servers: Record<string, unknown> } {
  const file = manifestPath(dataDir);
  let parsed: unknown = {};
  if (existsSync(file)) {
    try {
      parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    } catch {
      throw new Error(`mcp manifest is not valid JSON: ${file}`);
    }
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`mcp manifest is not a JSON object: ${file}`);
  }
  const root = parsed as Manifest;
  const key = root["mcpServers"] !== undefined ? "mcpServers" : root["servers"] !== undefined ? "servers" : "mcpServers";
  const current = root[key];
  const servers =
    typeof current === "object" && current !== null && !Array.isArray(current)
      ? (current as Record<string, unknown>)
      : {};
  return { root, key, servers };
}

function saveManifest(dataDir: string, root: Manifest, key: string, servers: Record<string, unknown>): void {
  root[key] = servers;
  mkdirSync(dirname(manifestPath(dataDir)), { recursive: true });
  writeFileAtomicSync(manifestPath(dataDir), `${JSON.stringify(root, null, 2)}\n`, 0o600);
}

function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

function valuesAfter(args: string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag && args[i + 1] !== undefined) out.push(args[i + 1]!);
  }
  return out;
}

function tunnelUrlFromDisk(dataDir: string): string | undefined {
  try {
    const raw = JSON.parse(
      readFileSync(join(dataDir, "push", "opentunnel", "default", "tunnel.json"), "utf8"),
    ) as { url?: unknown; hostname?: unknown };
    if (typeof raw.url === "string" && raw.url.trim() !== "") return raw.url.trim().replace(/\/+$/, "");
    if (typeof raw.hostname === "string" && raw.hostname.trim() !== "") {
      return `https://${raw.hostname.trim()}`;
    }
  } catch {
    // Missing or unreadable tunnel state: reported by the caller as no URL yet.
  }
  return undefined;
}

function withDeviceStore<T>(dataDir: string, fn: (store: DeviceStore) => T): T {
  const store = new DeviceStore(dataDir);
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

function pairOutput(dataDir: string, opts: PairOptions): string {
  const current = withDeviceStore(dataDir, (store) => store.currentCode());
  if (current === null) {
    throw new Error(
      "No current pairing code: the server is not running or its code expired. Start kou and run `kou pair` again.",
    );
  }
  const configured = opts.publicUrl?.trim().replace(/\/+$/, "") || undefined;
  const url = configured ?? tunnelUrlFromDisk(dataDir);
  const expires = new Date(current.expiresAt).toISOString();
  if (url !== undefined) {
    const target = `${url}/pair?code=${current.code}`;
    let qr = "";
    qrcodeTerminal.generate(target, { small: false }, (output) => {
      qr = output;
    });
    return `${qr}\nPair phone (one use, 10 minutes): ${target}\nCode: ${current.code}\nExpires: ${expires}`;
  }
  const hint =
    !remoteAccessEnabled({ dataDir, openTunnel: opts.openTunnel })
      ? "No public URL configured: set gateway.push.publicUrl or enable gateway.push.openTunnel, or use the server address with the code above."
      : "The tunnel is enabled but its public URL is not ready yet. Wait a moment and run `kou pair` again, or check the server log or Settings (Remote) for the address.";
  return `Pair phone (one use, 10 minutes): enter your server address and code ${current.code}.\nCode: ${current.code}\nExpires: ${expires}\n${hint}`;
}

function devicesListOutput(dataDir: string): string {
  const devices = withDeviceStore(dataDir, (store) => store.list());
  if (devices.length === 0) return "No devices paired.";
  return devices
    .map((device) => {
      const created = new Date(device.createdAt).toISOString();
      const seen = device.lastSeen === null ? "never" : new Date(device.lastSeen).toISOString();
      return `${device.id}  ${device.name}  ${device.revoked ? "revoked" : "active"}  created=${created}  lastSeen=${seen}`;
    })
    .join("\n");
}

async function devicesRevokeOutput(
  dataDir: string,
  rawId: string | undefined,
  opts: PairOptions,
): Promise<string> {
  const id = (rawId ?? "").trim();
  if (id === "") throw new Error("usage: kou devices revoke <id>");
  const response = await hostCommand(dataDir, opts, "/devices/revoke", { id });
  if (response.ok) return `Device ${id} revoked.`;
  const detail = await response.json().catch(() => ({})) as {error?:string};
  throw new Error(detail.error || `Could not revoke device (status ${response.status}).`);
}

async function hostCommand(dataDir: string, opts: PairOptions, path: string, body?: object): Promise<Response> {
  let token = "";
  try {
    token = readFileSync(hostAdminTokenPath(dataDir), "utf8").trim();
  } catch {
    // Missing file is reported below with the usual error.
  }
  if (token === "") {
    throw new Error("The local server is not running (no host admin token). Start kou and try again.");
  }
  const port = opts.port ?? 8788;
  const fetcher = opts.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetcher(`http://127.0.0.1:${port}${path}`, {
      method: body ? "POST" : "GET",
      redirect: "error",
      headers: { "content-type": "application/json", "x-kou-host-token": token },
      ...(body ? {body: JSON.stringify(body)} : {}),
    });
  } catch (error) {
    throw new Error(
      `Could not reach the local server at 127.0.0.1:${port}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return response;
}

/** Runs a command and returns the printed text. Separated so it can be tested. */
export async function runCli(argv: string[], dataDir: string, opts: PairOptions = {}): Promise<string> {
  const [group, action, ...rest] = argv;
  if (group === "update") {
    if (rest.length || (action !== undefined && action !== "--check")) return USAGE;
    const response = action === "--check"
      ? await hostCommand(dataDir, opts, "/update?refresh=1")
      : await hostCommand(dataDir, opts, "/update", {});
    const status = await response.json() as {error?: string};
    if (!response.ok || status.error) throw new Error(status.error || `Update failed (status ${response.status}).`);
    return JSON.stringify(status, null, 2);
  }
  if (group === "pair") return pairOutput(dataDir, opts);
  if (group === "devices") {
    if (action === "list") return devicesListOutput(dataDir);
    if (action === "revoke") return devicesRevokeOutput(dataDir, rest[0], opts);
    return USAGE;
  }
  if (group !== "mcp") return USAGE;

  if (action === "list") {
    const { servers } = readManifest(dataDir);
    const names = Object.keys(servers);
    if (names.length === 0) return "No MCP servers configured.";
    return names
      .map((name) => {
        const value = servers[name];
        const entry = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
        const where =
          typeof entry["command"] === "string"
            ? `stdio: ${entry["command"]} ${Array.isArray(entry["args"]) ? entry["args"].join(" ") : ""}`.trim()
            : `http: ${String(entry["url"] ?? "")}`;
        return `${name} — ${where}`;
      })
      .join("\n");
  }

  if (action === "add") {
    const name = rest[0];
    if (name === undefined || name.startsWith("-")) return USAGE;
    const command = valueAfter(rest, "--command");
    const url = valueAfter(rest, "--url");
    if ((command === undefined) === (url === undefined)) return "Pass --command or --url, only one.";
    const entry: Record<string, unknown> = {};
    if (command !== undefined) {
      entry["command"] = command;
      const rawArgs = valueAfter(rest, "--args");
      if (rawArgs !== undefined && rawArgs.trim() !== "") entry["args"] = rawArgs.split(/\s+/);
      const env = valuesAfter(rest, "--env");
      if (env.length > 0) {
        entry["env"] = Object.fromEntries(
          env.map((pair) => {
            const at = pair.indexOf("=");
            return at === -1 ? [pair, ""] : [pair.slice(0, at), pair.slice(at + 1)];
          }),
        );
      }
    } else {
      entry["url"] = url;
    }
    const { root, key, servers } = readManifest(dataDir);
    servers[name] = entry;
    saveManifest(dataDir, root, key, servers);
    return `Server "${name}" saved. Restart MCP with: kou mcp restart`;
  }

  if (action === "remove") {
    const name = rest[0];
    if (name === undefined) return USAGE;
    const { root, key, servers } = readManifest(dataDir);
    if (servers[name] === undefined) return `Server "${name}" does not exist.`;
    delete servers[name];
    saveManifest(dataDir, root, key, servers);
    return `Server "${name}" removed. Restart MCP with: kou mcp restart`;
  }

  if (action === "restart") {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "mcp.reload"), `${new Date().toISOString()}\n`);
    return "MCP is reloading.";
  }

  return USAGE;
}

function dataDirFromConfig(): string {
  const config = loadConfig();
  return resolve(process.cwd(), config.dataDir);
}

function cliOptionsFromConfig(): PairOptions {
  const raw = readRawConfigSync();
  if (typeof raw !== "object" || raw === null) return {};
  const gateway = (raw as Record<string, unknown>)["gateway"];
  if (typeof gateway !== "object" || gateway === null) return {};
  const push = (gateway as Record<string, unknown>)["push"];
  if (typeof push !== "object" || push === null) return {};
  const p = push as Record<string, unknown>;
  const publicUrl =
    typeof p["publicUrl"] === "string" && p["publicUrl"].trim() !== "" ? p["publicUrl"].trim() : undefined;
  const openTunnel = typeof p["openTunnel"] === "boolean" ? p["openTunnel"] : undefined;
  const portNumber = Number(p["port"]);
  const port = Number.isFinite(portNumber) && portNumber > 0 ? portNumber : undefined;
  return {
    ...(publicUrl !== undefined ? { publicUrl } : {}),
    ...(openTunnel !== undefined ? { openTunnel } : {}),
    ...(port !== undefined ? { port } : {}),
  };
}

const invoked = process.argv[1];
if (invoked !== undefined && /cli\.(ts|js)$/.test(invoked)) {
  try {
    const argv = process.argv.slice(2);
    const options = argv[0] === "pair" || argv[0] === "devices" || argv[0] === "update" ? cliOptionsFromConfig() : {};
    process.stdout.write(`${await runCli(argv, dataDirFromConfig(), options)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
