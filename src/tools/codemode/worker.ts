// QuickJS WASM sandbox worker for codemode `run`. One worker per call: the model's
// JavaScript never touches Node or the filesystem; every tool call crosses a JSON-only
// host bridge to the parent thread, where the real (gated) tools execute.
import { parentPort, workerData } from "node:worker_threads";
import type { MessagePort } from "node:worker_threads";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import type { QuickJSContext, QuickJSDeferredPromise, QuickJSHandle, QuickJSSyncVariant } from "quickjs-emscripten-core";
import releaseVariant from "@jitl/quickjs-wasmfile-release-sync";
import type { CodemodeHostMessage, CodemodeWorkerInput, CodemodeWorkerMessage } from "./protocol.js";

if (parentPort === null) throw new Error("codemode worker requires a parent port");
const port = parentPort as MessagePort;

const input = workerData as CodemodeWorkerInput;
const send = (message: CodemodeWorkerMessage): void => {
  port.postMessage(message);
};

let finished = false;

function bootstrapSource(manifest: CodemodeWorkerInput["manifest"]): string {
  return `(function () {
  var manifest = ${JSON.stringify(manifest)};
  async function call(request) {
    var raw;
    try {
      raw = JSON.stringify(request);
    } catch (e) {
      throw new Error("codemode: arguments are not JSON-serializable: " + (e && e.message ? e.message : String(e)));
    }
    var text = await __hostCall(raw);
    var env = JSON.parse(text);
    if (!env.ok) throw new Error(env.error);
    return env.value;
  }
  function format(arg) {
    if (typeof arg === "string") return arg;
    try {
      var s = JSON.stringify(arg);
      return s === undefined ? String(arg) : s;
    } catch (e) {
      return String(arg);
    }
  }
  function log() {
    var parts = [];
    for (var i = 0; i < arguments.length; i += 1) parts.push(format(arguments[i]));
    __hostLog(parts.join(" "));
  }
  globalThis.log = log;
  globalThis.console = { log: log, info: log, warn: log, error: log, debug: log };
  var rawTools = Object.create(null);
  for (var i = 0; i < manifest.core.length; i += 1) {
    (function (name) {
      rawTools[name] = function () {
        var args = [];
        for (var j = 0; j < arguments.length; j += 1) args.push(arguments[j]);
        return call({ kind: "core", name: name, args: args });
      };
    })(manifest.core[i]);
  }
  var serverNames = Object.keys(manifest.servers);
  for (var s = 0; s < serverNames.length; s += 1) {
    (function (server) {
      var ns = Object.create(null);
      var tools = manifest.servers[server];
      for (var t = 0; t < tools.length; t += 1) {
        (function (tool) {
          ns[tool] = function () {
            var args = [];
            for (var k = 0; k < arguments.length; k += 1) args.push(arguments[k]);
            return call({ kind: "mcp", server: server, tool: tool, args: args });
          };
        })(tools[t]);
      }
      rawTools[server] = new Proxy(ns, {
        get: function (target, prop) {
          if (typeof prop === "string" && prop in target) return target[prop];
          if (typeof prop === "symbol") return undefined;
          throw new Error("Unknown tool '" + server + "." + String(prop) + "'. Use codemode list and describe to see available tools and their schemas.");
        }
      });
    })(serverNames[s]);
  }
  globalThis.tools = new Proxy(rawTools, {
    get: function (target, prop) {
      if (typeof prop === "string" && prop in target) return target[prop];
      if (typeof prop === "symbol") return undefined;
      throw new Error("Unknown core tool or server '" + String(prop) + "'. Use codemode list for servers and their tools; core tools use their native names.");
    }
  });
})();`;
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function main(): Promise<void> {
  const QuickJS = await newQuickJSWASMModuleFromVariant(releaseVariant as unknown as QuickJSSyncVariant);
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(input.memoryLimitBytes);
  runtime.setMaxStackSize(input.stackLimitBytes);
  // The clock covers only the model's code: WASM load and bootstrap do not spend the limit.
  let deadline = Number.POSITIVE_INFINITY;
  let pausedMs = 0;
  let interrupted = false;
  runtime.setInterruptHandler(() => {
    if (Date.now() > deadline + pausedMs) {
      interrupted = true;
      return true;
    }
    return false;
  });
  const ctx: QuickJSContext = runtime.newContext();
  const pending = new Map<number, QuickJSDeferredPromise>();
  let nextCallId = 1;
  let promiseHandle: QuickJSHandle | undefined;

  const formatError = (handle: QuickJSHandle): string => {
    try {
      const dumped = ctx.dump(handle);
      if (dumped !== null && typeof dumped === "object") {
        const name = typeof (dumped as { name?: unknown }).name === "string" ? (dumped as { name: string }).name : "Error";
        const rawMessage = (dumped as { message?: unknown }).message;
        const message = rawMessage === undefined ? "" : String(rawMessage);
        const rawStack = (dumped as { stack?: unknown }).stack;
        const stack = typeof rawStack === "string" ? rawStack : "";
        const base = message === "" ? name : `${name}: ${message}`;
        return stack === "" ? base : `${base}\n${stack}`;
      }
      return typeof dumped === "string" ? dumped : JSON.stringify(dumped);
    } catch {
      return "codemode error";
    }
  };

  const finish = (message: { ok: true; resultJson: string } | { ok: false; error?: string; timeout?: true }): void => {
    if (finished) return;
    finished = true;
    try {
      promiseHandle?.dispose();
    } catch {
      // already disposed
    }
    send({ type: "done", ...message });
    port.close();
  };

  const fail = (text: string): void => {
    if (interrupted) {
      finish({ ok: false, timeout: true });
      return;
    }
    if (/out of memory/i.test(text)) {
      finish({
        ok: false,
        error: `codemode ran out of memory (limit ${Math.round(input.memoryLimitBytes / (1024 * 1024))} MiB)`,
      });
      return;
    }
    finish({ ok: false, error: text });
  };

  const pump = (): void => {
    if (finished || promiseHandle === undefined) return;
    for (let guard = 0; guard < 100_000 && !finished; guard += 1) {
      const jobs = runtime.executePendingJobs();
      if (jobs.error !== undefined) {
        const text = formatError(jobs.error);
        jobs.dispose();
        fail(text);
        return;
      }
      jobs.dispose();
      const state = ctx.getPromiseState(promiseHandle);
      if (state.type === "fulfilled") {
        let resultJson: string;
        try {
          const value = ctx.dump(state.value);
          resultJson = JSON.stringify(value === undefined ? null : value) ?? "null";
        } catch (err) {
          state.value.dispose();
          fail(`codemode result is not JSON-serializable: ${describeError(err)}`);
          return;
        }
        state.value.dispose();
        finish({ ok: true, resultJson });
        return;
      }
      if (state.type === "rejected") {
        const text = formatError(state.error);
        state.error.dispose();
        fail(text);
        return;
      }
      if (!runtime.hasPendingJob()) return;
    }
  };

  port.on("message", (message: CodemodeHostMessage) => {
    if (finished || message.type !== "hostResult") return;
    const deferred = pending.get(message.id);
    if (deferred === undefined) return;
    pending.delete(message.id);
    pausedMs = message.pausedMs;
    const value = ctx.newString(message.json);
    deferred.resolve(value);
    value.dispose();
    deferred.dispose();
    pump();
  });

  const hostCall = ctx.newFunction("__hostCall", (requestHandle) => {
    const request = ctx.getString(requestHandle);
    const id = nextCallId;
    nextCallId += 1;
    const deferred = ctx.newPromise();
    pending.set(id, deferred);
    send({ type: "hostCall", id, request });
    return deferred.handle;
  });
  ctx.setProp(ctx.global, "__hostCall", hostCall);
  hostCall.dispose();

  const hostLog = ctx.newFunction("__hostLog", (lineHandle) => {
    send({ type: "log", line: ctx.getString(lineHandle) });
  });
  ctx.setProp(ctx.global, "__hostLog", hostLog);
  hostLog.dispose();

  const boot = ctx.evalCode(bootstrapSource(input.manifest), "codemode-bootstrap.js");
  if (boot.error !== undefined) {
    const text = formatError(boot.error);
    boot.dispose();
    fail(text);
    return;
  }
  boot.dispose();

  deadline = Date.now() + input.timeoutMs;
  send({ type: "ready" });
  const evaluated = ctx.evalCode(`(async function () {\n${input.code}\n})()`, "codemode.js");
  if (evaluated.error !== undefined) {
    const text = formatError(evaluated.error);
    evaluated.dispose();
    fail(text);
    return;
  }
  promiseHandle = evaluated.value;
  pump();
}

void main().catch((err: unknown) => {
  if (!finished) {
    finished = true;
    send({ type: "done", ok: false, error: describeError(err) });
    port.close();
  }
});
