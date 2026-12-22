import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostController } from "../../src/main/host";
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

  it("removes one saved provider and clears the active one without touching the others", async () => {
    secure.available = true;
    const dir = mkdtempSync(join(tmpdir(), "kou-host-"));
    dirs.push(dir);
    const stored = {
      provider: "codex",
      baseUrl: "",
      model: "codex/gpt",
      apiKey: "",
      connector: "codex",
      source: "codex:session",
      sources: ["codex:session"],
      savedProviders: [
        {
          provider: "opencode",
          baseUrl: "",
          model: "opencode/primary",
          apiKey: "",
          connector: "opencode",
          source: "opencode:opencode-go",
          sources: ["opencode:opencode-go"],
        },
      ],
    };
    writeFileSync(
      join(dir, "host-config.json"),
      JSON.stringify({ data: Buffer.from(JSON.stringify(stored), "utf8").toString("base64") }),
      "utf8",
    );
    const host = new HostController({
      userDataDir: dir,
      appRoot: dir,
      packaged: false,
      enabled: false,
      onStatus: () => {},
    });
    expect(host.providers().map((item) => item.provider)).toEqual(["opencode"]);
    await host.removeProvider(0);
    expect(host.providers()).toEqual([]);
    await expect(host.removeProvider(0)).rejects.toThrow("Local provider unavailable");
    await host.clearActiveProvider();
    expect(host.getConfig()).toEqual({ provider: "", baseUrl: "", model: "", apiKey: "" });
    const reopened = new HostController({
      userDataDir: dir,
      appRoot: dir,
      packaged: false,
      enabled: false,
      onStatus: () => {},
    });
    expect(reopened.getConfig()).toEqual({ provider: "", baseUrl: "", model: "", apiKey: "" });
    expect(reopened.providers()).toEqual([]);
    const internals = reopened as unknown as { childEnvironment(): NodeJS.ProcessEnv };
    const env = internals.childEnvironment();
    expect(env.PROVIDER).toBeUndefined();
    expect(env.MODEL).toBeUndefined();
    expect(env.KOU_CONNECTOR_SOURCES).toBeUndefined();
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
    expect(host.providers()).toEqual([
      {
        provider: "custom",
        name: undefined,
        model: "manual",
        baseUrl: "http://192.0.2.10:4010/v1",
        fallback: undefined,
      },
    ]);
  });
});
