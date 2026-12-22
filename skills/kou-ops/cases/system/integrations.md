# Integrations

Situations: the person wants Gmail or Calendar · asks why Google is not connected · wants to disconnect a Google account.
Not covered: another service that is not official ([[extend]]), any other setting ([[configure]]).
The settings surface: [[../../references/configuration]].

## Connect a Google account

**When**: the person wants Kou to search or read Gmail, or read Calendar events.

**Before acting**: official Google integrations are read-only — Gmail `search` and `read`, Calendar `events`; Drive is not available yet. The person connects and disconnects from the app's Integrations screen; the server generates the OAuth URL and the client opens the browser. Never ask for a Google password, an authorization code or a token in chat, and never write tokens into a file or message.

1. Check whether the server has `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` configured (optionally `GOOGLE_REDIRECT_URI`, default `http://127.0.0.1:8788/integrations/google/callback`). If one is missing, name the missing variable, show the redirect URI to register in Google Cloud and stop.
2. Point the person to Integrations → Official → Connect Google account. The app opens the browser and waits; the account's email appears as the label once connected.
3. Verify the connection from status or with one read-only `gmail` (`search`) or `calendar` (`events`) call. It came out if the call returns data without exposing tokens.
4. Say which account is connected and that access is read-only. Disconnecting runs from the same Integrations screen and deletes the stored tokens.

**If it fails**: redirect URI mismatch — show the exact `redirectUri` from the Integrations screen for Google Cloud; denied or cancelled — the account stays disconnected and can retry; expired or revoked token — reconnect from the screen; remote Docker/Linux — the OAuth callback return is pending, so connect from the local instance for now; not configured — the screen shows why and needs the missing environment variable.

**Before closing**: the account is connected or the missing configuration was named. A capability nobody verified is not a capability.

**Escalate**: the person asks for a service beyond Gmail and Calendar read-only, such as sending mail, editing Calendar or Drive; explain the limit in one phrase and send them to [[extend]].
