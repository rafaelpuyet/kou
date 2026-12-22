import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  addMcpServer,
  listMcpServers,
  McpManager,
  parseMcpAccess,
  parseMcpAddInput,
  parseMcpName,
  reloadMcpServers,
  removeMcpServer,
} from "../../src/main/mcp";

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "kou-mcp-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const code = async (p: Promise<unknown>, c: string) => expect(p).rejects.toMatchObject({ message: c });
const read = (d: string) => JSON.parse(readFileSync(join(d, "mcp.json"), "utf8"));

describe("mcp storage", () => {
  it("adds, lists, removes, and touches reload marker", async () => {
    const d = tmp();
    expect(await listMcpServers(d)).toEqual([]);
    await addMcpServer(d, { name: "remote", url: "https://example.com/mcp" });
    expect(read(d)).toEqual({ mcpServers: { remote: { url: "https://example.com/mcp" } } });
    const m = join(d, "mcp.reload"),
      first = statSync(m).mtimeMs;
    await addMcpServer(d, { name: "local", command: "node", args: ["a.js"] });
    expect(statSync(m).mtimeMs).toBeGreaterThan(first);
    expect((await listMcpServers(d)).sort()).toEqual(["local", "remote"]);
    await removeMcpServer(d, "remote");
    expect(await listMcpServers(d)).toEqual(["local"]);
    await code(removeMcpServer(d, "remote"), "invalid");
    const manager = new McpManager(() => d);
    expect(await manager.list()).toEqual(["local"]);
    await manager.reload();
    expect((await manager.list()).length).toBe(1);
  });
  it("preserves existing flat and servers manifests and unknown fields", async () => {
    const d = tmp();
    const flat = { old: { url: "https://old.example/mcp", headers: { A: "b" }, note: 1 } };
    writeFileSync(join(d, "mcp.json"), JSON.stringify(flat));
    await addMcpServer(d, { name: "new", url: "https://new.example/mcp" });
    expect(read(d)).toEqual({ ...flat, new: { url: "https://new.example/mcp" } });
    const wrapped = { extra: 1, servers: { one: { command: "node", args: [], env: { X: "y" } } } };
    writeFileSync(join(d, "mcp.json"), JSON.stringify(wrapped));
    await addMcpServer(d, { name: "two", url: "https://two.example/mcp" });
    expect(read(d)).toEqual({
      extra: 1,
      servers: { ...wrapped.servers, two: { url: "https://two.example/mcp" } },
    });
    expect(await listMcpServers(d)).toEqual(["one", "two"]);
  });
  it("rejects dual containers, duplicates, invalid input, and bad names", async () => {
    const d = tmp();
    writeFileSync(
      join(d, "mcp.json"),
      JSON.stringify({ servers: { a: { url: "https://a.example/mcp" } }, mcpServers: {} }),
    );
    await code(listMcpServers(d), "manifest");
    writeFileSync(join(d, "mcp.json"), JSON.stringify({ servers: { a: { url: "https://a.example/mcp" } } }));
    await code(addMcpServer(d, { name: "A", url: "https://b.example/mcp" }), "duplicate");
    for (const n of ["", "a b", "__proto__", "servers", "x".repeat(65), 1])
      expect(() => parseMcpName(n)).toThrow("invalid");
    expect(parseMcpName("Good.name-1_x")).toBe("Good.name-1_x");
    expect(() => parseMcpAddInput({ name: "a", url: "https://x.example/mcp", extra: 1 })).toThrow("invalid");
    expect(() => parseMcpAddInput({ name: "a", url: "https://x.example/mcp?q=1" })).toThrow("invalid");
    expect(() => parseMcpAddInput({ name: "a", url: "https://u:p@x.example/mcp" })).toThrow("invalid");
    expect(() => parseMcpAddInput({ name: "a", command: "node", args: ["\u202e"] })).toThrow("invalid");
    await code(addMcpServer(d, { name: "b", command: "node", args: [1] }), "invalid");
  });
  it("protects malformed manifests, symlinks, and missing data dirs", async () => {
    const d = tmp();
    await code(listMcpServers(join(d, "nope")), "unavailable");
    for (const bad of ["{x", "[]", JSON.stringify({ servers: "x" }), JSON.stringify({ a: { url: "" } })]) {
      writeFileSync(join(d, "mcp.json"), bad);
      await code(addMcpServer(d, { name: "ok", url: "https://x.example/mcp" }), "manifest");
      expect(readFileSync(join(d, "mcp.json"), "utf8")).toBe(bad);
    }
    rmSync(join(d, "mcp.json"));
    writeFileSync(join(d, "real.json"), "{}");
    try {
      symlinkSync(join(d, "real.json"), join(d, "mcp.json"));
      await code(addMcpServer(d, { name: "ok", url: "https://x.example/mcp" }), "manifest");
    } catch (e) {
      if (!["EPERM", "EACCES", "EINVAL", "ENOSYS"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
    }
    rmSync(join(d, "mcp.json"), { force: true });
    mkdirSync(join(d, "mcp.reload"));
    await code(reloadMcpServers(d), "manifest");
    rmSync(join(d, "mcp.reload"), { recursive: true });
    writeFileSync(join(d, "mcp.reload"), "");
    utimesSync(join(d, "mcp.reload"), new Date(0), new Date(0));
    await reloadMcpServers(d);
    expect(statSync(join(d, "mcp.reload")).mtimeMs).toBeGreaterThan(0);
  });
});

describe("mcp access", () => {
  const access = { readOnly: true, ask: false, tools: { search: "ask" as const, write: "deny" as const } };
  it("persists access on add and keeps exact behavior when absent", async () => {
    const d = tmp();
    await addMcpServer(d, { name: "plain", url: "https://a.example/mcp" });
    expect(read(d)).toEqual({ mcpServers: { plain: { url: "https://a.example/mcp" } } });
    await addMcpServer(d, { name: "guarded", command: "node", args: ["a.js"], access });
    expect(read(d)).toEqual({
      mcpServers: {
        plain: { url: "https://a.example/mcp" },
        guarded: { command: "node", args: ["a.js"], kouAccess: access },
      },
    });
    const manager = new McpManager(() => d);
    expect(await manager.access("guarded")).toEqual(access);
    expect(await manager.access("plain")).toEqual({ readOnly: false, ask: false, tools: {} });
    const marker = statSync(join(d, "mcp.reload")).mtimeMs;
    expect(await manager.setAccess("guarded", { readOnly: false, ask: true, tools: {} })).toBe(true);
    expect(await manager.access("guarded")).toEqual({ readOnly: false, ask: true, tools: {} });
    expect(statSync(join(d, "mcp.reload")).mtimeMs).toBe(marker);
  });
  it("converts string entries and preserves unknown fields", async () => {
    const d = tmp();
    writeFileSync(
      join(d, "mcp.json"),
      JSON.stringify({
        extra: true,
        servers: {
          legacy: "https://legacy.example/mcp",
          rich: {
            url: "https://rich.example/mcp",
            headers: { A: "b" },
            note: "keep",
            kouAccess: { readOnly: true, ask: true, tools: { old: "deny" } },
          },
        },
      }),
    );
    const manager = new McpManager(() => d);
    expect(await manager.access("legacy")).toEqual({ readOnly: false, ask: false, tools: {} });
    expect(await manager.setAccess("legacy", access)).toBe(true);
    expect(await manager.setAccess("rich", access)).toBe(true);
    expect(read(d)).toEqual({
      extra: true,
      servers: {
        legacy: { url: "https://legacy.example/mcp", kouAccess: access },
        rich: {
          url: "https://rich.example/mcp",
          headers: { A: "b" },
          note: "keep",
          kouAccess: access,
        },
      },
    });
  });
  it("rejects invalid access payloads and prototype traps", async () => {
    const d = tmp();
    await addMcpServer(d, { name: "srv", url: "https://a.example/mcp" });
    const manager = new McpManager(() => d);
    await code(manager.setAccess("missing", access), "invalid");
    await code(manager.setAccess("__proto__", access), "invalid");
    const bad: unknown[] = [
      null,
      [],
      { readOnly: false, ask: false },
      { readOnly: false, ask: false, tools: {}, extra: true },
      { readOnly: 1, ask: false, tools: {} },
      { readOnly: false, ask: "false", tools: {} },
      { readOnly: false, ask: false, tools: [] },
      { readOnly: false, ask: false, tools: { t: "allow" } },
      { readOnly: false, ask: false, tools: { "": "deny" } },
      { readOnly: false, ask: false, tools: { "a\nb": "deny" } },
      { readOnly: false, ask: false, tools: { ["__proto__"]: "deny" } },
      { readOnly: false, ask: false, tools: { constructor: "deny" } },
      { readOnly: false, ask: false, tools: { toString: "deny" } },
      Object.assign(Object.create({ readOnly: false }), { ask: false, tools: {} }),
      { readOnly: false, ask: false, tools: Object.create({ t: "deny" }) },
    ];
    const getter = { ask: false, tools: {} } as Record<string, unknown>;
    Object.defineProperty(getter, "readOnly", { enumerable: true, get: () => false });
    bad.push(getter);
    const trapTools = {};
    Object.defineProperty(trapTools, "t", { enumerable: true, get: () => "deny" });
    bad.push({ readOnly: false, ask: false, tools: trapTools });
    for (const payload of bad) {
      expect(() => parseMcpAccess(payload)).toThrow("invalid");
      await code(manager.setAccess("srv", payload as never), "invalid");
    }
    expect(read(d)).toEqual({ mcpServers: { srv: { url: "https://a.example/mcp" } } });
    expect(() => parseMcpAddInput({ name: "x", url: "https://x.example/mcp", access: { ask: false, tools: {} } })).toThrow("invalid");
  });
});
