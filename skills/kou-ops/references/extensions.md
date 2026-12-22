# External tools and local scripts

Give kou a capability it does not have through an MCP server (a service it talks to) or a local script
registered as an MCP server. No extension carries code inside kou. Official Gmail and Calendar read-only
access is connected from the app's Integrations screen; do not build an MCP substitute for those two.

## MCP servers and codemode

External tools are MCP servers over HTTP or stdio. `<dataDir>/mcp.json` takes a JSON object of
servers and is the surface the agent edits; `MCP_SERVERS` and the config file feed the same map
underneath, and a later source wins by name. Each entry is a URL or a command with args. Local MCP
scripts live in `<dataDir>/tools/` and are registered in `mcp.json` with a stdio `command` and
`args` (for example `node` and the script path). Malformed JSON is ignored for server loading,
never fatal. A stdio server inherits only the minimal allowlist (`PATH`, `HOME`, `DATA_DIR`, `TZ`, …)
plus its declared `env`; `KOU_VAULT_KEY` and `KOU_BROWSER_CDP` are never passed, even if named.

Each server entry can carry `kouAccess`:

```json
"weather": {
  "url": "https://mcp.example.com",
  "kouAccess": {
    "readOnly": true,
    "ask": false,
    "tools": { "delete_alert": "deny", "publish": "ask" }
  }
}
```

- `readOnly: true` blocks every tool not marked `readOnlyHint` by the server; read-only tools stay
  allowed.
- `ask: true` asks for approval on every call to that server.
- `tools` maps the server's original MCP tool names to `ask` or `deny`; `deny` wins over `readOnly`
  and over `ask`.
- Rules are read from `mcp.json` on every call, so edits apply immediately (no `kou mcp restart`).
  A missing file or entry, or no `kouAccess`, keeps the default allowed behavior. A corrupt
  `mcp.json` or an invalid `kouAccess` entry (unknown key, wrong type, rule other than
  `ask`/`deny`) fails closed and blocks MCP calls.

External tools are not native. The agent reaches them only through the `codemode` tool:

- `list` — servers and their tools, with optional `server`, `query`, `limit` and `offset`.
- `describe` — input and output schemas for chosen `server.tool` names or a whole server.
- `run` — the body of an async function that calls `await tools.<server>.<tool>(args)` and the
  available core tools as `await tools.<name>(args)`, logs with `log(...)`, and returns a JSON
  result. The limit is a fixed 60 s; long jobs belong to `bash` and `process_manage`.

Names are normalized to `snake_case` (`my_server.get_weather`), with numeric suffixes on collision;
the agent sees and uses the same normalized names in `list`, `describe` and code. A configured
server and its tools are allowed by default; `permissions.tools.mcp` can ask or deny every
external call, `permissions.tools.codemode` can ask or deny the tool itself, and per-server
`kouAccess` rules add or restrict access as above.

Adding a server or a local script needs `kou mcp restart` (no restart of kou); the live catalog
picks it up on the next reload.

## Boundaries

- The person's configured rules govern every external call; keep new servers scoped to their own
  tools.
- A capability that needs a credential the person has not stored is not yours to invent: name the
  missing variable.
- An integration that lives outside kou — an account, a service with its own subscription — is
  installed by the person; you explain the limit in one phrase and stop.
