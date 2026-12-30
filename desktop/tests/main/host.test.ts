import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostController } from "../../src/main/host";
import { resolveLaunch } from "../../src/main/host-env";
import type { HostConfig } from "../../src/shared/types";

const secure = vi.hoisted(() => ({ available: false }));
const spawnMock = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", () => ({
  spawn: (...args: unknown[]) => spawnMock(...args),
}));

vi.mock("electron", () => ({
  safeStorage: {
    isEncryptionAvailable: () => secure.available,
    encryptString: (text: string) => Buffer.from(text, "utf8"),
    decryptString: (buffer: Buffer) => buffer.toString("utf8"),
  },
}));

const dirs: string[] = [];
afterEach(() => {
  secure.available = false;
  spawnMock.mockReset();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function environmentFor(config: HostConfig | null, saved: HostConfig[] = []): NodeJS.ProcessEnv {
  const dir = mkdtempSync(join(tmpdir(), "kou-host-"));
  dirs.push(dir);
  const host = new HostController({
    userDataDir: dir,
    appRoot: dir,
    packaged: false,
    enabled: true,
    onStatus: () => {},
  });
  const internals = host as unknown as {
    config: HostConfig | null;
    savedProviders: HostConfig[];
    childEnvironment(): NodeJS.ProcessEnv;
  };
  internals.config = config;
  internals.savedProviders = saved;
  return internals.childEnvironment();
}

function environmentOf(host: HostController): NodeJS.ProcessEnv {
  return (host as unknown as { childEnvironment(): NodeJS.ProcessEnv }).childEnvironment();
}

function storedConfig(config: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "kou-host-"));
  dirs.push(dir);
  const file = join(dir, "host-config.json");
  writeFileSync(file, JSON.stringify({ data: Buffer.from(JSON.stringify(config), "utf8").toString("base64") }));
  const open = () =>
    new HostController({ userDataDir: dir, appRoot: dir, packaged: false, enabled: false, onStatus: () => {} });
  return { dir, file, open };
}

describe("desktop host server program", () => {
  it("starts the native server of an update and still starts the previous one after a rollback", () => {
    const dir = mkdtempSync(join(tmpdir(), "kou-host-"));
    dirs.push(dir);
    const executable = join(dir, "KouServer.exe");
    writeFileSync(executable, "");
    const host = { packaged: true, appRoot: dir } as Parameters<typeof resolveLaunch>[0];
    expect(resolveLaunch(host, dir)).toMatchObject({ executable, args: [] });
    mkdirSync(join(dir, "dist"));
    writeFileSync(join(dir, "dist", "index.js"), "");
    expect(resolveLaunch(host, dir)).toMatchObject({ executable, args: [join(dir, "dist", "index.js")] });
  });
});

describe("desktop host server environment", () => {
  it("forwards connector sources from saved providers for a cross-provider fallback", () => {
    const env = environmentFor(
      {
        provider: "openai-compatible",
        baseUrl: "http://192.0.2.10:4010/v1",
        model: "primary",
        apiKey: "test-key",
      },
      [
        {
          provider: "opencode",
          baseUrl: "",
          model: "opencode/secondary",
          apiKey: "",
          sources: ["opencode:opencode"],
        },
        {
          provider: "openai",
          baseUrl: "",
          model: "openai/secondary",
          apiKey: "",
          sources: ["opencode:opencode"],
        },
      ],
    );
    expect(env.PROVIDER).toBe("openai-compatible");
    expect(env.KOU_CONNECTOR_SOURCES).toBe("opencode:opencode");
  });

  it("merges and dedupes active and saved connector sources", () => {
    const env = environmentFor(
      {
        provider: "custom",
        baseUrl: "http://192.0.2.10:4010/v1",
        model: "primary",
        apiKey: "test-key",
        sources: ["codex:default", "opencode:opencode"],
      },
      [
        {
          provider: "opencode",
          baseUrl: "",
          model: "opencode/secondary",
          apiKey: "",
          sources: ["opencode:opencode", "claude:default"],
        },
      ],
    );
    expect(env.KOU_CONNECTOR_SOURCES).toBe("codex:default,opencode:opencode,claude:default");
  });

  it("keeps only connector references for a linked OpenCode account", () => {
    const env = environmentFor({
      provider: "opencode",
      baseUrl: "",
      model: "opencode/secondary",
      apiKey: "stale-key",
      connector: "opencode",
      source: "opencode",
      extra: { OPENCODE_GO_API_KEY: "stale-extra-key" },
    });
    expect(env.API_KEY).toBeUndefined();
    expect(env.OPENCODE_GO_API_KEY).toBeUndefined();
    expect(env.KOU_CONNECTOR).toBe("opencode");
    expect(env.KOU_CONNECTOR_SOURCE).toBe("opencode:opencode");
    expect(env.KOU_CONNECTOR_SOURCES).toBe("opencode:opencode");
  });

  it("reads legacy linked references stored in extra without their key snapshot", () => {
    const env = environmentFor({
      provider: "opencode",
      baseUrl: "",
      model: "opencode/secondary",
      apiKey: "stale-key",
      extra: {
        KOU_CONNECTOR: "opencode",
        KOU_CONNECTOR_SOURCE: "opencode:opencode-go",
        OPENCODE_GO_API_KEY: "stale-extra-key",
      },
    });
    expect(env.API_KEY).toBeUndefined();
    expect(env.OPENCODE_GO_API_KEY).toBeUndefined();
    expect(env.KOU_CONNECTOR).toBe("opencode");
    expect(env.KOU_CONNECTOR_SOURCE).toBe("opencode:opencode-go");
    expect(env.KOU_CONNECTOR_SOURCES).toBe("opencode:opencode-go");
  });

  it("preserves a manually configured OpenCode key", () => {
    const env = environmentFor({
      provider: "opencode",
      baseUrl: "",
      model: "opencode/secondary",
      apiKey: "manual-key",
      extra: { OPENCODE_GO_API_KEY: "manual-extra-key" },
    });
    expect(env.API_KEY).toBe("manual-key");
    expect(env.OPENCODE_GO_API_KEY).toBe("manual-extra-key");
    expect(env.KOU_CONNECTOR_SOURCES).toBeUndefined();
  });

  it("strips snapshotted keys from saved linked configs but preserves manual ones", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kou-host-"));
    dirs.push(dir);
    const host = new HostController({
      userDataDir: dir,
      appRoot: dir,
      packaged: false,
      enabled: false,
      onStatus: () => {},
    });
    await host.saveConfig({
      provider: "opencode",
      baseUrl: "",
      model: "opencode/secondary",
      apiKey: "legacy-key",
      connector: "opencode",
      source: "opencode:opencode",
      extra: { OPENCODE_GO_API_KEY: "legacy-extra-key" },
    });
    expect(host.getConfig()).toEqual({
      provider: "opencode",
      baseUrl: "",
      model: "opencode/secondary",
      apiKey: "",
      connector: "opencode",
      source: "opencode:opencode",
      sources: ["opencode:opencode"],
    });
    await host.saveConfig({
      provider: "opencode",
      baseUrl: "",
      model: "opencode/manual",
      apiKey: "manual-key",
      extra: { OPENCODE_GO_API_KEY: "manual-extra-key" },
    });
    expect(host.getConfig()).toEqual({
      provider: "opencode",
      baseUrl: "",
      model: "opencode/manual",
      apiKey: "manual-key",
      extra: { OPENCODE_GO_API_KEY: "manual-extra-key" },
    });
  });

  it("adds keys and forgets providers live, without a restart and without them coming back", async () => {
    secure.available = true;
    const linked = (provider: string, ...sources: string[]) => ({
      provider, baseUrl: "", model: `${provider}/a-model`, apiKey: "", connector: provider, source: sources[0], sources,
    });
    const { dir, open } = storedConfig({
      ...linked("codex", "codex:session"),
      savedProviders: [linked("opencode", "opencode:opencode-go", "opencode-zen:opencode-go")],
    });
    mkdirSync(join(dir, "data", "push"), { recursive: true });
    writeFileSync(join(dir, "data", "push", "host-admin.token"), "host-token\n");
    vi.stubEnv("KOU_DESKTOP_DATA_DIR", join(dir, "data"));
    const calls: { method?: string; token: unknown; body: unknown }[] = [];
    let status = 200;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      expect(url).toMatch(/\/providers\/keyed$/);
      calls.push({
        method: init.method,
        token: (init.headers as Record<string, string>)["x-kou-host-token"],
        body: JSON.parse(String(init.body)),
      });
      return new Response("{}", { status });
    });
    const host = open();
    Object.assign(host, { state: "running", serverDir: dir });

    const address = { kind: "openai-compatible", baseUrl: "http://192.0.2.10:4010/v1/", apiKey: "" };
    expect(await host.addProvider({ ...address, name: "Casa" })).toBe("openai-compatible");
    expect(await host.addProvider({ ...address, name: "Año 2", apiKey: "k2" })).toBe("custom-ano-2");
    expect(calls).toEqual([
      { method: "PUT", token: "host-token", body: { provider: "openai-compatible", label: "Casa", baseURL: "http://192.0.2.10:4010/v1", apiKey: "" } },
      { method: "PUT", token: "host-token", body: { provider: "custom-ano-2", label: "Año 2", baseURL: "http://192.0.2.10:4010/v1", apiKey: "k2" } },
    ]);
    await expect(host.addProvider({ kind: "oc-go", name: "", baseUrl: "", apiKey: "" })).rejects.toThrow();
    status = 400;
    await expect(host.addProvider({ kind: "oc-go", name: "", baseUrl: "", apiKey: "bad" })).rejects.toThrow();
    status = 200;

    await host.forgetProvider("openai-compatible");
    expect(calls.at(-1)).toMatchObject({ method: "DELETE", body: { provider: "openai-compatible" } });
    const count = calls.length;
    await host.forgetProvider("opencode");
    await host.forgetProvider("codex");
    // Accounts are unlinked by the server itself; here they only stop being declared.
    expect(calls).toHaveLength(count);

    const env = environmentOf(open());
    expect(env.PROVIDER).toBeUndefined();
    expect(env.KOU_CONNECTOR_SOURCES).toBeUndefined();
    expect(JSON.parse(env.KOU_PROVIDERS ?? "")).toEqual([calls[1]?.body]);
  });

  it("gives its current keys again to a server that restarted by itself", async () => {
    secure.available = true;
    const key = (provider: string) => ({ provider, baseUrl: "http://192.0.2.10:4010/v1", model: "", apiKey: provider });
    const { dir, open } = storedConfig({ ...key("custom-a"), savedProviders: [key("custom-b")] });
    const token = join(dir, "data", "push", "host-admin.token");
    mkdirSync(join(dir, "data", "push"), { recursive: true });
    writeFileSync(token, "first");
    vi.stubEnv("KOU_DESKTOP_DATA_DIR", join(dir, "data"));
    const calls: string[] = [];
    let answer = (_call: string): Response => new Response("{}");
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (!url.endsWith("/providers/keyed")) return new Response("{}");
      const call = `${init?.method} ${JSON.parse(String(init?.body)).provider}`;
      calls.push(call);
      return answer(call);
    });
    const host = open();
    Object.assign(host, { state: "running", serverDir: dir });
    const check = () => (host as unknown as { checkHealth(run: number): Promise<void> }).checkHealth(0);
    await check();
    await host.forgetProvider("custom-a");
    calls.length = 0;
    await check();
    expect(calls).toEqual([]);
    writeFileSync(token, "second");
    await check();
    expect(calls).toEqual(["PUT custom-b", "DELETE custom-a"]);

    answer = () => { throw new TypeError("fetch failed"); };
    await host.forgetProvider("custom-b");
    calls.length = 0;
    answer = (call) => new Response("{}", { status: call === "DELETE custom-b" ? 500 : 200 });
    await check();
    answer = () => new Response("{}");
    await check();
    await check();
    expect(calls).toEqual(["DELETE custom-a", "DELETE custom-b", "DELETE custom-a", "DELETE custom-b"]);

    let forgetting: Promise<void> | undefined;
    await host.addProvider({ kind: "openai-compatible", name: "", baseUrl: "http://192.0.2.10:4010/v1", apiKey: "k" });
    writeFileSync(token, "third");
    answer = (call) => {
      if (call.startsWith("PUT")) forgetting ??= host.forgetProvider("openai-compatible");
      return new Response("{}");
    };
    await check();
    await forgetting;
    calls.length = 0;
    await check();
    expect(calls).toContain("DELETE openai-compatible");
  });

  it("never sends the hosted service's saved key along with another address", () => {
    secure.available = true;
    const extra = { OPENCODE_GO_API_KEY: "go-key" };
    const { open } = storedConfig({
      provider: "openai-compatible", baseUrl: "http://192.0.2.10:4010/v1", model: "", apiKey: "", extra,
      savedProviders: [{ provider: "oc-go", baseUrl: "", model: "", apiKey: "", extra }],
    });
    const sent = JSON.parse(environmentOf(open()).KOU_PROVIDERS ?? "") as { provider: string; apiKey: string }[];
    expect(sent.map((item) => [item.provider, item.apiKey])).toEqual([["openai-compatible", ""], ["oc-go", "go-key"]]);
  });

  it("stops passing the active key once its provider is removed, even with the server off", async () => {
    secure.available = true;
    const { open } = storedConfig({
      provider: "oc-go", baseUrl: "https://opencode.ai/zen/go/v1", model: "oc-go/a-model", apiKey: "manual-key", savedProviders: [],
    });
    const host = open();
    expect(environmentOf(host)).toMatchObject({ PROVIDER: "oc-go", API_KEY: "manual-key" });
    expect(await host.addProvider({ kind: "oc-go", name: "", baseUrl: "", apiKey: "new-key" })).toBe("oc-go");
    expect(environmentOf(host).API_KEY).toBe("new-key");
    await host.forgetProvider("oc-go");
    const env = environmentOf(open());
    for (const name of ["PROVIDER", "MODEL", "API_KEY", "OPENCODE_GO_API_KEY", "KOU_PROVIDERS"]) expect(env[name]).toBeUndefined();
  });

  it("gives every saved key its own id on upgrade, keeping the one in use and a backup", () => {
    secure.available = true;
    const compatible = (port: number, name?: string) => ({
      provider: "openai-compatible", ...(name ? { name } : {}), baseUrl: `http://192.0.2.10:${port}/v1`, model: "m", apiKey: "k",
    });
    const { file, open } = storedConfig({
      ...compatible(1, "Casa"),
      savedProviders: [compatible(2, "Trabajo"), compatible(1), compatible(3), compatible(2)],
    });
    const before = readFileSync(file, "utf8");
    const ids = () => (JSON.parse(environmentOf(open()).KOU_PROVIDERS ?? "") as { provider: string }[]).map((item) => item.provider);
    expect(ids()).toEqual(["openai-compatible", "custom-trabajo", "custom-192-0-2-10-3"]);
    expect(readFileSync(`${file}.bak`, "utf8")).toBe(before);
    const after = readFileSync(file, "utf8");
    expect(ids()).toHaveLength(3);
    expect(readFileSync(file, "utf8")).toBe(after);
  });

  it("migrates a legacy linked config with a backup before rewriting it", () => {
    secure.available = true;
    const dir = mkdtempSync(join(tmpdir(), "kou-host-"));
    dirs.push(dir);
    const legacy = {
      provider: "opencode",
      baseUrl: "",
      model: "opencode/secondary",
      apiKey: "legacy-key",
      connector: "opencode",
      source: "opencode",
      extra: { OPENCODE_GO_API_KEY: "legacy-extra-key" },
      savedProviders: [
        {
          provider: "custom",
          baseUrl: "http://192.0.2.10:4010/v1",
          model: "manual",
          apiKey: "manual-key",
        },
      ],
    };
    const file = join(dir, "host-config.json");
    writeFileSync(
      file,
      JSON.stringify({ data: Buffer.from(JSON.stringify(legacy), "utf8").toString("base64") }),
      "utf8",
    );
    const host = new HostController({
      userDataDir: dir,
      appRoot: dir,
      packaged: false,
      enabled: false,
      onStatus: () => {},
    });
    expect(host.getConfig()).toEqual({
      provider: "opencode",
      baseUrl: "",
      model: "opencode/secondary",
      apiKey: "",
      connector: "opencode",
      source: "opencode:opencode",
      sources: ["opencode:opencode"],
    });
    expect(existsSync(`${file}.bak`)).toBe(true);
    expect(readFileSync(`${file}.bak`, "utf8")).toContain(Buffer.from(JSON.stringify(legacy), "utf8").toString("base64"));
    const migrated = JSON.parse(
      Buffer.from(JSON.parse(readFileSync(file, "utf8")).data, "base64").toString("utf8"),
    );
    expect(migrated.apiKey).toBe("");
    expect(migrated.extra).toBeUndefined();
    expect(migrated.savedProviders[0].apiKey).toBe("manual-key");
    expect(JSON.parse(environmentOf(host).KOU_PROVIDERS ?? "")).toEqual([
      { provider: "custom", baseURL: "http://192.0.2.10:4010/v1", apiKey: "manual-key" },
    ]);
  });
});
