# Desktop integrations

## What can be done today

The person opens Integrations from the sidebar. The screen shows the MCP servers of the active
profile as integrations, grouped into connected ones and those that need attention.

The active server's inventory is shown. The Windows application can add and remove
entries from the local `mcp.json` file of the server it manages. The user confirms the
destination or program in a system window. The change requests a reload through `mcp.reload`.
Saving an entry does not prove the server responds. The connection and tools are checked
through `/inventory`. Entries from the base configuration and remote profiles are viewed
without modifying them.

The first version accepts HTTP(S) addresses without credentials or parameters and local
programs with one argument per line. Do not paste keys into arguments. Headers and environment
variables of existing entries are kept on the server. They are not sent to the interface. Tools
keep the same execution rules as the rest of MCP.

## Permissions

For MCP, the managed entry optionally includes `kouAccess`. The `readOnly` and `ask` values start
disabled. Exceptions in `tools` are identified by the original name and accept `ask` or `deny`.
When running a tool, general and specific blocks are respected first. Reading requires the server's
explicit `readOnlyHint`. If authorization is required, the approval applies to that call.
Permissions are checked again when the response arrives. If permission cannot be requested, the
operation does not continue.

These controls apply to calls Kou makes to MCP. The description of operations depends on the
server. An installed program keeps its own operating system permissions. Anyone able to modify the
configuration file will also be able to modify the rules.
