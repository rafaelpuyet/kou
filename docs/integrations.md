# Desktop integrations

## What can be done today

The person opens Integrations from the profile sidebar. Official shows Google Workspace with
Google Calendar and Gmail connectable through a Google account. Google Drive stays as a
"Coming soon" service with no connection or permission controls. The catalog is closed and
ships with Kou. An MCP server can connect separately, and cannot register as official or
request another service's permissions.

### Google account connection (read-only)

The server holds the Google OAuth client configuration: `GOOGLE_CLIENT_ID` and the optional
`GOOGLE_CLIENT_SECRET` per environment. `GOOGLE_REDIRECT_URI` is also optional and defaults to
`http://127.0.0.1:8788/integrations/google/callback`. Without `GOOGLE_CLIENT_ID` the app shows
the integration as not configured, displays the redirect URI to register in Google Cloud and
offers no connect action.

Connecting is read-only:

- Gmail: search messages and read one message (headers, snippet and a body capped at 8000
  characters). Kou never sends, drafts, labels or deletes mail.
- Google Calendar: list events in a time range with summary, start, end, location, a truncated
  description and attendee count. Kou never creates, edits or deletes events.

The requested scopes are `openid`, `email`,
`https://www.googleapis.com/auth/gmail.readonly` and
`https://www.googleapis.com/auth/calendar.events.readonly`, with `access_type=offline` and
`prompt=consent` so Google returns a refresh token.

The connection flow:

1. The desktop app asks the server for an authorization URL (`POST /integrations/google/auth`).
   The server generates it with PKCE (`S256`) and a single-use random `state` valid for ten
   minutes, kept in memory, and returns only the URL.
2. The desktop app opens the URL in the system browser. The person signs in and grants the
   read-only permissions.
3. Google redirects the browser to the server callback
   (`GET /integrations/google/callback?code&state&error`). The callback is public because the
   browser carries no device token. It validates and consumes the state, exchanges the code at
   the token endpoint with the saved PKCE verifier, reads the account email from the Gmail
   profile when available, and paints a simple success or error page without secrets.
4. The server stores the tokens in `<dataDir>/integrations/google.json` with an atomic write and
   mode `0600` where the operating system supports it. When the access token is within 60
   seconds of expiry, the server refreshes it with the refresh token and persists the result.
5. The server status route and the renderer expose only `available`, `connected`, `email`,
   `scopes` and `redirectUri`. Tokens, the refresh token and the client secret never reach the
   renderer, the model, the chat or the logs.
6. Disconnecting (`POST /integrations/google/disconnect`) deletes the stored token immediately
   and stops local use. It does not revoke the grant in the Google account.

The app shows the Gmail and Calendar services as available once the account is connected. The
email address is shown only as a label. While waiting for the browser, the app polls the server
status about every two seconds and stops after five minutes, when the person can try again.
Cancelling, denying or letting the request expire leaves the account disconnected. The MCP
tab keeps working the same way for external servers.

The first version completes the callback on the local managed instance, where the browser and
the server share the machine. Returning OAuth to a remote server on Docker or Linux remains
pending; the connect flow is not available there until that return path is decided.

### MCP

In MCP the active server's inventory is shown. The Windows application can add and remove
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

Connecting a Google account requires explicit consent in Google for the read-only scopes
listed above. Disconnecting removes the local token; revoking the grant in the Google account
is still done from the person's Google account page.

For MCP, the managed entry optionally includes `kouAccess`. The `readOnly` and `ask` values start
disabled. Exceptions in `tools` are identified by the original name and accept `ask` or `deny`.
When running a tool, general and specific blocks are respected first. Reading requires the server's
explicit `readOnlyHint`. If authorization is required, the approval applies to that call.
Permissions are checked again when the response arrives. If permission cannot be requested, the
operation does not continue.

These controls apply to calls Kou makes to MCP. The description of operations depends on the
server. An installed program keeps its own operating system permissions. Anyone able to modify the
configuration file will also be able to modify the rules.

The [Calendar](https://www.gstatic.com/images/branding/productlogos/calendar_2026/v2/web/192px.svg),
[Drive](https://www.gstatic.com/images/branding/productlogos/drive_2026/v2/web/192px.svg) and
[Gmail](https://www.gstatic.com/images/branding/productlogos/gmail_2026/v2/web/192px.svg) logos are
included locally from Google Workspace.

## Agent tools

Calendar and Gmail are available to the agent as native read-only tools, `calendar` and
`gmail`, both behind the same permission and audit gate as the other tools. `gmail` supports
`search` and `read`; `calendar` supports `events` with optional ISO 8601 `timeMin` and `timeMax`
(default now to seven days ahead), an optional `calendarId` (default `primary`) and
`maxResults` from 1 to 50. When no Google account is connected, the tools return a readable
message pointing the person to Integrations instead of a token error. Tool results carry message
or event content and never include tokens.

## Pending official-account work

1. Define how the OAuth callback returns to a server running on Docker or Linux when the
   client that opens the browser is not on the server machine. The server already generates the
   authorization URL and the client authenticates.
2. Decide which additional official services to integrate beyond Gmail and Calendar, their
   scope and order. Google Drive stays "Coming soon" for now.
3. Consider explicit revocation of the Google grant from the disconnect action, identifying
   authorization by profile and stable account id, and showing a last successful check. These
   are not part of the current base.
