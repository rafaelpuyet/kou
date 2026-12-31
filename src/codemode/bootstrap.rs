//! JavaScript bootstrap that exposes `log`, `console`, and the `tools` proxy over the bridge.
use super::protocol::CodemodeManifest;

pub(super) fn bootstrap_source(manifest: &CodemodeManifest) -> String {
    let manifest_json = serde_json::to_string(manifest).unwrap_or_else(|_| "{}".to_owned());
    BOOTSTRAP_TEMPLATE.replacen("__MANIFEST__", &manifest_json, 1)
}

const BOOTSTRAP_TEMPLATE: &str = r#"(function () {
  var manifest = __MANIFEST__;
  var waiting = new Map();
  var nextCall = 1;
  globalThis.__hostResult = function (id, text) {
    var resolve = waiting.get(id);
    waiting.delete(id);
    if (resolve) resolve(text);
  };
  async function call(request) {
    var raw;
    try {
      raw = JSON.stringify(request);
    } catch (e) {
      throw new Error("codemode: arguments are not JSON-serializable: " + (e && e.message ? e.message : String(e)));
    }
    var text = await new Promise(function (resolve) {
      var id = nextCall++;
      waiting.set(id, resolve);
      __hostCall(id, raw);
    });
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
})();"#;
