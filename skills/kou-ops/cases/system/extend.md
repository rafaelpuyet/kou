# Extend

Situations: kou cannot do what the person needs · an MCP server has to be added · a local script has to be registered as an MCP server.
Not covered: changing a setting that already exists ([[configure]]), or writing a skill ([[../skills/write]]).
The contract: [[../../references/extensions]].

Origin: 2026-10-27 — a capability was promised twice and never written, because nothing said where an extension lives.

## Add a capability

**When**: the person asks for something no tool covers — a service, an API, a check that has to run on its own.

**Before acting**: see what already exists before writing anything. Read the configured MCP servers and the
tool list. Official Gmail and Calendar read-only access is connected from Integrations ([[integrations]]); if a
tool already does it, this is not an extension.

**Steps**:
1. Name what covers it today, or say that nothing does. It came out if you can list the configured servers and
   point at the closest thing that exists.
2. Add the server or local script to `<dataDir>/mcp.json` — a URL, or a command with args — or write a local
   MCP script under `<dataDir>/tools/` and register it there with a stdio `command` and `args` — as
   [[../../references/extensions]] shows. Run `kou mcp restart`, and tell the person it is reachable through
   `codemode` (`list`, `describe`, `run`). It came out if the entry reads back as valid JSON with the URL or
   command and the reload log shows the server.
3. Say what the server or script can do and which tools it exposes.

**If it fails**: a failed server stays in the catalog and answers with a readable error — read the reason in the
log and fix the manifest or connection rather than renaming the server. A corrupt `mcp.json` or an invalid
`kouAccess` fails closed; fix it before claiming the tool works.

**Before closing**: the tool is visible after the reload and reachable through `codemode`, or the limit was
explained in one phrase. A capability nobody verified is not a capability.

**Escalate**: it needs a credential the person has not stored; or it is a service that has to live outside kou, in
which case the person installs it and you only explain the limit.
