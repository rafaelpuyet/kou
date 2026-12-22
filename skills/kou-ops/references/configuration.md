# Configuration

Two surfaces, and they never mix: `kou.config.json` holds settings, `.env` holds secrets. Provider entries in
`providers.json` are non-secret data (endpoint, dialect and the name of the variable that holds the key). A secret
written into the JSON is a leak that gets committed.

`kou.config.example.json` is the template with every key and its default. Read it before inventing a key: if it is
not there, it does not exist.

## The areas

| Area | What it decides |
| :--- | :--- |
| `modelProfiles` | model profiles keyed by stable id; `default` always exists and cannot be deleted. Each is `{ name, primary: { provider, model, reasoning, contextWindow }, fallback }`, where `provider` names a `providers.json`/built-in entry or the manual endpoint from `PROVIDER`/`BASE_URL`/`API_KEY`, `reasoning` is per target (`provider-default` by default; `minimal`, `low`, `medium`, `high`, `xhigh`, `none`), `contextWindow` is an optional positive integer or `null` for the catalog/config, and `fallback` is another target (with its own provider, model, reasoning and window) or `null`. Names are unique case-insensitively; sessions, subagents and routines store the canonical id and pick profiles by name or id; editable live from Settings → Models & profiles |
| `permissions.tools` | optional rule per tool: legacy `ask` or `deny` for the whole tool, or an object mapping an action (or `*`) to `auto`, `ask` or `deny`; every tool and action runs by default |
| `permissions.exec` | optional `ask`/`deny` glob patterns over the full shell command; deny patterns win, then tool/action rules, then ask patterns |
| `review` | the background reviewer, and whether it runs |
| `subagents` | how long an idle background subagent session lives (`ttlHours`, default 8); no concurrency cap |
| `voice` | which engine speaks, its voice, language, speed and format |
| `timezone` | the user timezone for routines and `date` (`KOU_TZ` wins over it) |
| `curator` | when an unused skill goes idle and when it is archived |
| `gateway` | channels, the push options, and the question timeout |
| `memory`, `memoryDir` | the memory budgets and where the memory lives |
| `dataDir` | the state root: sessions, backlog, routine store, scratch |

There is no global `model` or `provider` key and no `profile`/`profiles` block. Model choice lives only in
`modelProfiles`; the default profile is used by new sessions and sessions that do not choose another one. A legacy
config migrates on start to this shape, keeping a `.bak` copy and removing the old keys.

`MCP_SERVERS` is a separate surface: it takes a JSON object of servers, and the same map can live in the config
file. `<dataDir>/mcp.json` wins over both and also registers local MCP scripts from `<dataDir>/tools/`.
External tools are reached only through the `codemode` tool. Malformed JSON is ignored, not fatal.

## Where it lives

| What | Where |
| :--- | :--- |
| Skills | `<dataDir>/profiles/default/skills` first (the installation copy), then `<repo>/skills` (shared, versioned) |
| Session, backlog, routine store, scratch | `dataDir` (`kou.db`, `sets`/`records` in the same DB, `todo/items.json`, `todo/closures.jsonl`, `cron/jobs.json`, `scratch/`) |
| Identity | `<dataDir>/profiles/default/` (`SOUL.md`, `USER.md`, `MEMORY.md`, `TODO.md`, `CALENDAR.md`, `activity/`, `skills/`) |
| Memory notes | `<dataDir>/<memoryDir>/` (default `memory`; `MEMORY_DIR` overrides `memoryDir`) |
| Journal | `<dataDir>/<memoryDir>/journal/default/<date>.md` |
| Search index | `<dataDir>/.cache/memory-search/default/index.sqlite` (derived; rebuilds from the markdown) |
| Routine run history | the routine tool (`log`, `get_state`), and `dataDir` under its own store |
| Configuration | `kou.config.json` in the working directory (one installation per `dataDir`; no per-profile overlay), editable with `read`, `write` and `edit` |
| Provider entries | `providers.json` in the working directory; non-secret entries pointing at endpoints and key variable names; credentials stay in the environment or synchronized sources |
| MCP servers | `<dataDir>/mcp.json` (with local scripts in `<dataDir>/tools/`), `MCP_SERVERS` or the config file; later sources win by name ([[extensions]]) |
| Voice | `<dataDir>/voice.json` (app choices, 0600 when it holds a key), seeded by `voice` in the config; local Phonon runtime, model and voice download to `<dataDir>/voice/phonon` |
| Usage and telemetry | `<dataDir>/usage.jsonl` (append-only local use, never pruned) and `<dataDir>/telemetry.json` (anonymous opt-out toggle and install state), editable at Settings → Usage and `GET/POST /settings` (`telemetry`); `KOU_TELEMETRY_URL` unset uses the built-in endpoint, a URL overrides it, and empty or `off` disables telemetry |

The scheduler store is kou's: never edit it by hand. Everything the agent needs from it, the `routine` tool already
answers.

## Google integrations

Gmail and Calendar are official read-only integrations connected by the person from the app's Integrations screen:
the server generates the OAuth URL and the client opens the browser. The server needs `GOOGLE_CLIENT_ID` and
`GOOGLE_CLIENT_SECRET` (and optionally `GOOGLE_REDIRECT_URI`, default
`http://127.0.0.1:8788/integrations/google/callback`). Tokens live at `<dataDir>/integrations/google.json`
(mode 0600) and never reach the model, the renderer or the logs. When connected, the agent uses the gated tools
`gmail` (`search` and `read`) and `calendar` (`events`); without a connection they answer with a not-connected
error. Drive is still upcoming, and the OAuth callback return for a remote Docker/Linux server is pending, so
connect from the local instance for now. The case is [[../../cases/system/integrations]].

## Voice

One engine speaks at a time, chosen by `voice.provider`. `speak` picks the live choice up on the next call, no restart.

| Engine | `voice.provider` | Needs | Pick it when |
| :--- | :--- | :--- | :--- |
| Local model (default) | `phonon` | nothing installed by hand: the `ptts` runtime (~8–10 MB), a ~75 MB model per language and the selected voice download on first use into `<dataDir>/voice/phonon` | always, unless a remote endpoint or an installed external tool is preferred |
| OpenAI-compatible | `openai` | `voice.openai = { baseUrl, apiKey, model, voice, format }` (format `mp3` or `wav`, default `mp3`; `voice` defaults to `alloy`) | the person has a speech endpoint |
| External tool | the key under `voice.providers` | the tool installed | the person already has one (piper, espeak, say…) |

- `speak` tries the chosen engine first, then local Phonon, then OpenAI-compatible when `baseUrl` and `model` are set. Every failed attempt is aggregated in the error; the app's test button runs only the chosen engine so a fallback does not hide a failure.
- `voice.language` is the first thing to ask: it picks the local Phonon language model (`en`, `es`, `fr`, `de` or `pt`).
- `voice.voice` names a Phonon catalog voice for that language (for example `Noa`, `Iker`, `Zoey`, `Easton`) and defaults to empty, which uses the model's default voice. `voice.speed` is local-only (0.5–3, default 1.0, mapped to Phonon's `duration_delta`). `speak` accepts per-call `voice`, `language` and `provider`.
- An external engine is `providers.<name> = { command, args, format }`: `args` must carry `{output}`, may carry `{text}`, and `format` is `mp3` or `wav`.
- Audio is written under `<dataDir>/voice/`. What goes to `speak` is written for the ear: no markdown, emoji or links, and symbols, acronyms and decimals spelled as they are said. Nothing rewrites it — the voice reads exactly what you send.

## What needs a restart

The config file is read once at startup. A hand-edited change to permissions, model profiles, channels, curator or
subagents in `kou.config.json` takes effect on the next start: the person restarts the server from the desktop app
or host, or its service supervisor restarts it. You do not restart it yourself. `kou.config.json` remains editable
with the file tools.

Permissions (including shell patterns) and model profiles edited from the app's Settings tabs are persisted back
into `kou.config.json` and apply immediately without a restart: a permission change applies to the next tool call,
a model-profile change to the next resolution, and the capabilities (vision, audio, video, documents/PDF) refresh
at once (an invalid or empty provider/model has none). A session's model profile changes from the chat's selector
and applies from the next turn. Changes saved through the app's settings surface (`POST /settings`: `voice`, `stt`,
`memory`, `compactionThreshold`, `telemetry`) are persisted under `dataDir` (`voice.json`, `stt.json`,
`search.json`, `tuning.json`, …) and apply live to the next turn, `speak` call or search without a restart.

## How to change it

Edit the config with `read`, `write` and `edit` (the exact config file is valid for the file tools). Re-read the
file before editing it — it may have changed since you last saw it. Write the smallest diff, keep the `$comment`
keys that explain a block, and never reorder unrelated keys. Permissions and `modelProfiles` edited here are read
at startup; the app's Permissions and Models & profiles tabs edit the same keys in this file and apply them live.
Model profiles are stored keyed by id (`default` plus generated ids); keep each id unchanged when renaming a
profile, because sessions, subagents and routines store the id.

Then verify by reading back: the file on disk shows the new value, or the next run logs it. A change nobody
verified is a change you cannot claim.

If the change needs a secret you do not have, say which variable is missing and stop. You never ask for a secret,
never write one into a file, and never repeat one you saw.

## Environment

Core: `PROVIDER`, `BASE_URL`, `API_KEY` (manual provider endpoint credentials; they do not choose a model or a
global provider), `DATA_DIR`, `MEMORY_DIR`, `MCP_SERVERS`, `LOG_LEVEL`, `TZ`, `KOU_TZ` (precedence `KOU_TZ` >
config `timezone` > `TZ`).

Voice and transcription: `STT_LANGUAGE`, `KOU_STT_PROVIDER`. Browser: `KOU_SEARCH_ORDER`,
`KOU_SEARCH_MARKET`, `KOU_BROWSER_ARGS`, `KOU_BROWSER_CHANNEL`, `KOU_BROWSER_EXECUTABLE`,
`KOU_BROWSER_CDP`. Vault: `KOU_VAULT_KEY` (legacy migration only; the PIN is set in the app).
Memory extras: `EMBEDDINGS_BASE_URL`, `EMBEDDINGS_MODEL`,
`EMBEDDINGS_API_KEY`, `RERANKER_BASE_URL`, `RERANKER_MODEL`, `RERANKER_API_KEY`. Limits and timeouts:
`KOU_TOOL_TIMEOUT_MS`, `KOU_STEP_TIMEOUT_MS`, `KOU_CHUNK_TIMEOUT_MS`, `KOU_FIRST_CHUNK_TIMEOUT_MS`,
`KOU_RETRY_BACKOFF_MS`, `KOU_TURN_INACTIVITY_MS`, `KOU_APPROVAL_TIMEOUT_MS`, `KOU_QUESTION_TIMEOUT_MS`,
`KOU_MAX_ITERATIONS`, `KOU_MAX_CONTINUATIONS`, `KOU_EXEC_ENV`. Integrations and telemetry:
`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`, `KOU_TELEMETRY_URL` (unset uses the built-in
public endpoint; a URL overrides it; empty or `off` disables the anonymous telemetry requests).

`.env` is read at startup; `mcp.json` in the data dir wins over both for MCP servers, and `kou mcp restart`
reloads them without restarting kou. The complete list with defaults lives in
`.env.example` and in `src/env.ts`: those two are the truth, this page is the map.

## No chat commands

There are no chat commands: every message, including text that starts with `/`, is an ordinary message to the
agent. Stopping or restarting kou comes from the desktop app or host, or from the service supervisor; vault
credentials and the PIN are managed from Settings in desktop or Android. Permissions and model profiles are changed
in the app's Settings tabs (Models & profiles, Permissions), which apply live, or by editing `kou.config.json`,
which is read at the next start; a session's model profile is chosen from the chat's selector.

Host commands run on the server machine (inside the container in Docker): `kou pair` prints the current pairing
code, public URL and QR; `kou devices list` and `kou devices revoke <id>` list paired devices and revoke one from
the host (a paired client can only unlink itself); `kou mcp list`, `add`, `remove` and `restart` manage MCP
servers. Prefer the `routine`/`sessions`/`extend` tools for their own surfaces over editing stores by hand.
