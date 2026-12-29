# Architecture

kou is a single-process agent runtime: one Node process composes a **gateway** for desktop and mobile clients, the **agent loop**, **routines**, background **subagents** and a **self-review**, all on
one state directory. The push channel serves HTTP and WebSocket clients inside the same
process. A single instance owns the state directory.

The shared SQLite opener applies pending versions of `kou.db` in one transaction with a
backup before upgrading existing data. Version 3 consolidates schema changes formerly
performed during ordinary reads. Review steps use separate `review-<uuid>` transcripts
with their source, model and reason. They stay outside the conversation context.

Shutdown stops admission, preserves interrupted turn checkpoints and waits for call
recordings, running routines, background workers and reviews before
closing shared tools and releasing the instance lock. Concurrent stop requests share one promise.

```
              ┌─────────────── channels ───────────────┐
 user ─text─▶ │ push (desktop and mobile clients)     │
              └─────────┬──────────────────────┬───────┘
                        │ Incoming             │ deliver()
                        ▼                      │
                  Gateway ─────────────────────┘
                        │ per-session turn slots; sessions run concurrently;
                        │ a new message aborts only its session's turn
                        ▼
                  handleTurn (src/app/turn/turn.ts)
```

## Boot

`composeApp` (`src/app.ts`) wires everything in this order:

1. **Config** — `kou.config.json` parsed against a zod schema, tolerantly: an invalid value falls
   back to its default with a warning, and unknown top-level keys are named and ignored. Environment
   overrides apply on top (env wins). A legacy config with the removed global `model`/`provider`
   keys, old `{ model, fallback }` profiles or installation `profile`/`profiles` blocks migrates on
   load to the named model-profile shape, writes a `.bak` copy next to `kou.config.json` and removes
   the old keys; the migration is idempotent.
2. **Timezone** — `KOU_TZ` > config `timezone` > `TZ`, written to `process.env.TZ` before anything
   reads local time. Routine schedules, `date` and the runtime block all follow it.
3. **Directories and logging** — `DATA_DIR` (default `./data`), the memory folder, the model cache
   (`DATA_DIR/models`), then the rotating, redacted log at `DATA_DIR/logs/agent.log`.
4. **Seeds** — agenda files (`TODO.md`, `CALENDAR.md`), identity templates (`SOUL.md`, `USER.md`,
   `MEMORY.md`) on first read, the two default routines (once; a deleted job is not re-seeded,
   internal ones are backfilled), and the product skills copied into the installation.
5. **Policy and model** — permission rules, provider plan, tool registry, curator (immediately,
   then every `curator.everyHours`), MCP servers, subagent pool.
6. **Gateway** — session cursor, push channel, routine scheduler (60 s tick), and any subagent result held
   from a previous shutdown.
7. **Lifecycle** — `SIGUSR1` is swallowed before anything else (it would expose the vault key
   through the inspector); `SIGINT`/`SIGTERM` are handled from the first line of boot. A 60 s
   interval is the handle that keeps the event loop alive when nothing else does. The desktop
   host or the service supervisor stops and restarts the process; an orderly shutdown keeps turn
   checkpoints for resume on the next start.

## State (`DATA_DIR`, default `./data`)

| Path | What |
|------|------|
| `profiles/default/SOUL.md`, `USER.md`, `MEMORY.md` | identity and base memory (char-capped, injection-scanned) |
| `profiles/default/TODO.md`, `CALENDAR.md` | agenda files |
| `profiles/default/skills/` | skills installed in the installation (bundled `skills/` is the fallback) |
| `memory/` | knowledge notes (markdown with wikilinks) |
| `memory/journal/default/` | daily journal (`DD-MM-YYYY.md`, flat chronological `## DD-MM-YYYY HH:MM` entries with `session: … · routine: … · source: …` metadata and the activity body; inactive windows carry a fixed note) |
| `profiles/default/activity/` | append-only activity logs (`DD-MM-YYYY.md`, `## HH:MM` blocks with comment metadata: session, routine, source and an optional deduplication key), outside the memory search index |
| `kou.db` | chat sessions: `sessions` (`id`, `name`, `is_default`, `created_at`, `last_at`, `model_profile`, the canonical model-profile id; empty = default), `messages` (transcripts keyed by session id in the `agent` column), `meta` (per-session cursor), `summaries`, `events`, `notices`, `pending_subagent_results`, `agent_sessions` (subagent session registry, with `profile`, the canonical model-profile id), `subagent_runs` (in-flight subagent runs keyed by session id: phase, goal outcome, delivery stamp), `turn_checkpoints` (in-flight turn state keyed by session id: turn id, owner, saved model messages, tool calls and delivery flags), `turn_checkpoint_media` (attached media bytes referenced by a hash from checkpoint state and removed with the checkpoint), `model_capabilities` (per `provider/model` input modalities: `vision`, `audio`, `video`, `documents` as 1/0/NULL for unknown, `source` `catalog`/`learned` and `updated_at`, plus `context_window`, the published window in tokens, 0 when the provider publishes none and NULL until it is asked), `setup` (one row once the first run is finished) |
| `.cache/memory-search/default/index.sqlite` | derived search index (deletable; rebuilds from the markdown) |
| `models/` | in-process ONNX models (embeddings, reranker, speech-to-text), downloaded on first use |
| `push/queue.sqlite` | permanent client events, including tool progress, confirmations, reactions and pending interaction references |
| `trash/<session id>/` | a deleted chat until it is restored or erased: `archive.sqlite` plus its files under `inbox/`, `calls/` and `push/voice-uploads/` |
| `cron/jobs.json`, `cron/executions.jsonl`, `cron/.tick.lock` | routine definitions, recent execution summaries and tick lock. Full run state is in `kou.db` under `routine_sessions`. |
| `routine/state/<name>.json` | per-routine state, injected into the next run |
| `vault/` | encrypted credentials (`credentials.json`), PIN metadata and verifier (`pin.json`), local key pepper (`pepper.txt`), the key of what is used without asking (`auto.key`) and failed-attempt lockout state (`lockout.json`), all mode `0600` |
| `mcp.json`, `tools/` | external MCP server manifest and local MCP scripts registered with a stdio `command` and `args` |
| `integrations/google.json` | Google account tokens (`accessToken`, optional `refreshToken`, `expiresAt`, `email`, `scopes`) written atomically with mode `0600`; never sent to the renderer, the model or the logs |
| `connector-sources.json` | non-secret provider `{connector, source}` references of imported synchronized accounts; merged at boot with `KOU_CONNECTOR_SOURCES`/`KOU_CONNECTOR_SOURCE` and legacy `providers.json` references; an unlinked provider stays as `dismissed` |
| `official-clients.json` | per official client (`claude`, `chatgpt`, `antigravity`, `grok`): `enabled`; absent until the person turns one on |
| `antigravity-installation-id` | random id that Antigravity's private configuration keeps between runs; absent until its first use |
| `custom-models.json` | model ids the person added by hand, by provider |
| `scratch/codemode/` | spilled codemode outputs larger than the inline bound |
| `chrome-profile/` | container Chromium profile (CDP on 127.0.0.1:9222) |
| `browser-tabs.json` | managed browser tabs (URL, order, active tab per run) reopened after a restart; ignored for an external CDP browser |
| `usage.jsonl` | append-only local model usage ledger, never pruned: one JSON line per request with tokens, provider/model, origin and outcome; no prompts, responses or tool arguments |
| `push/remote-access.json` | the remote access switch as the person last left it (`enabled`); absent until they first use it |
| `telemetry.json` | anonymous telemetry state: `enabled` (default `true`), `installId`, `installSent`, `lastHeartbeatAt` and `usageOffset`; never mixed with `usage.jsonl` |
| `logs/agent.log` | rotating, redacted log |

There is one installation per `DATA_DIR`. Identity is fixed at `profiles/default/` (`SOUL.md`,
`USER.md`, `MEMORY.md`, agenda files, `activity/` and installed skills), and knowledge notes and
the journal live in the **memory folder** (`memoryDir`, default `memory`; `MEMORY_DIR` overrides),
with the journal under `journal/default/`. The derived search index lives at
`.cache/memory-search/default/`. Sessions, routines, tasks and scratch live in the data directory.
A missing memory folder is created on demand. Installation profiles do not exist: there is no
per-profile config overlay, override or env var, and model selection is handled by model profiles
(see Providers).

## Turn

1. **Session id** — the installation has one or more named chat sessions (`sessions`). Every channel
   message targets a `sessionId`; transcripts are keyed by session id (the `agent` column on
   `messages`). Each session is an equal clone of the same assistant: same system prompt, persona,
   tools, MCP and skills; only its transcript, frozen context, compaction and model profile
   (`sessions.model_profile`, empty = the default profile) are private. The first session is the
   default (`is_default`) and is only the destination for system notices, for routines/notifications
   created without an explicit session, and for approval/handoff cards from system routines without
   a binding; the default can change, and deleting it passes the flag to the oldest remaining
   session. The installation never has fewer than one session. Legacy data migrates the single
   conversation to a default session with id `kou` named `Kou`. Scheduled runs, progress review
   batches and subagents are ephemeral and never write chat transcripts.
2. **Skills** — the skills index lives in the system prompt; a skill is loaded by naming it with
   the `skill` tool. There is no leading-token command.
3. **Frozen system prompt** — `getFrozenSystem` builds identity + guidance + memory + skills index +
   runtime block **once per chat session** and caches it. A memory edit is persisted but does not
   rebuild it mid-session (prefix-cache preservation); it appears on the next compaction of that
   session. The sections live in `src/agent/prompt/`, one constant per section grouped by subject:
   `identity`, `environment`, `judgment`, `work`, `tools`, `communication` and `runs`.
   `sections.ts` is the single table with their order, the roles that read each one and the tools it
   needs. Every role opens with the same bytes, up to `# This run`, so the prefix cache reuses them.
   `communication.ts` is the only place that says how to talk to the person and when to use text, an
   audio, a widget or a file: the person's own way of writing, no marks or phrases typical of a language
   model, and up to four bubbles of at most 120 characters. Routine and task-review notices share the
   voice sections but deliver one text without attachments. Arguments live in the tool descriptions,
   and formats and procedures in the `kou-ops` skill, so each fact is written once. Tests check which
   sections each role receives, not their wording.
   Routine runs, task reviews and Dreaming end with the text of their role.
4. **Preflight** — `turnPreflight` checks the system prompt, summary, pending messages and tool
   schemas against the compaction limit (see [Session and compaction](#session-and-compaction)).
   This is the fallback for a session that still needs compaction at the start of a turn.
   **Append-only requests** — what the provider already received is never rewritten, so its prefix
   cache keeps matching. A user row stores in `raw` the exact message sent (time stamp, `[msg:N]`
   tag, quoted reply) and later turns replay `raw` untouched. Retry and continuation notes are
   appended to the conversation as rows named `harness`, hidden from the visible chat; follow-up
   calls that must not act declare the same tools with `toolChoice: "none"`. The gateway session
   id is derived from the logical context and the account credential, so it survives a restart.
5. **Stream** — `streamOnce` (ai-sdk `streamText`) with the toolset. Every tool call passes through
   `gated()` → `Policy.check` (deny by default) → approval when interactive.
6. **Wrap-up** — the turn has a shared budget of 500 model rounds. `KOU_MAX_ITERATIONS` can lower it.
   Each started model call spends one round across streams, retries, fallback and continuations.
   If the cap stops the turn, one final call that cannot act saves a private summary outside that budget.
   If that call fails, the transcript records the limit. A completed delivery or explicit silence
   can still close the turn on the last round.
7. **Delivery** — plain model text is **private**. The model calls `send_message` once with
   `kind: "message"`, `"reply"` or `"react"`: `message` is the normal action, `reply` quotes an
   message only when there are several and it would not be clear which one is being answered, and `react` puts an emoji when a reaction replaces or complements a message; `reply`
   and `react` require `replyTo` (message ID), and `react` takes one `emoji` with no text or
   bubbles. Messages and replies accept one to four
   `bubbles` (each `text` and/or `media`), validated together before any delivery; legacy `text`
   stands for a single bubble. Automated runs may pass `context`, stored privately for the bound
   session's next turn even with `[SILENT]`. Same-step calls are batched and validated together:
   when all are valid they go out once, in order (a routine joins its texts into one message). When
   any is invalid, broken JSON included, or `[SILENT]` is mixed with another call, nothing is
   delivered, each call returns its reason and the model writes all of them again in the next step;
   validation failures include the zero-based bubble index when applicable. The bubbles of a call
   are stored in one transaction. If the channel rejects a later call of a batch, the earlier ones
   are not repeated and only the missing ones are requested. A channel rejection resets the attempt for retry, while policy and approval blocks
   keep their existing behavior. A queued or delivered result, or a standalone `[SILENT]`, stops
   the SDK tool loop and the outer continuation. Calls behind the delivery can only inspect status.
   If the model finishes without attempting delivery, it is nudged up to `KOU_MAX_CONTINUATIONS`
   rounds (default 10, or unlimited with `0`/`-1`).
   Push records separate message events; long text and multiple attachments can take several
   messages within the same bubble.
8. **After the turn** — the gateway closes the turn and returns its outcome. A background check
   uses the same compaction limit with the newly stored messages of that session. The next
   turn for that session waits before recording its input and reads the updated summary and
   cursor. A message superseded by a newer one before it was recorded is stored right before it.
   Other sessions keep working concurrently.

### Deleted chats

`src/trash/` moves a deleted chat out of the live stores, so no query has to filter it. The archive
holds its rows of `sessions`, `messages`, `meta`, `summaries`, `notices` and review progress, its push
events, the routines bound to it with their state and its to-dos. Its files move with it: only those
in `inbox/`, `calls/` and pending voice uploads that no other chat, record, to-do or routine mentions. Work
in flight (checkpoint, pending subagent results) is discarded. Run history, the journal, memory and
subagent transcripts are not part of the chat and stay.

- **Order.** The archive is completed first, and removing the `sessions` row commits the delete; events,
  routines, to-dos and files follow, each copied before it is removed. A restore commits when the row is
  back. Startup and an hourly pass drop an archive whose chat is still live and finish any delete or
  restore that was interrupted.
- **Restore.** Rows are copied by column name and keep their ids. The chat never returns as the
  default one, takes a free name if its own is in use (`Name (2)`) and falls back to the default model
  profile if its own is gone. Routines count from the restore, so missed occurrences do not run, and an
  overdue one-shot comes back paused.
- **Purge.** Seven days after the delete the same pass erases the archive, its files and what its
  notification sources had collected.

### Turn checkpoints

A chat turn writes a synchronous checkpoint to `turn_checkpoints` on every model call (saved
messages and a reset tool-call list), tool start/end and `send_message` delivery flag change.
Media bytes in saved model messages are stored by hash in `turn_checkpoint_media` and replaced by a
reference in the state JSON, never serialized inline; loading restores the bytes, including rows
written by older releases, and a missing reference leaves the value as saved. A new message and a
provider failure clear it; an orderly shutdown keeps it
(`ServerShutdownInterrupt`), and a hard kill simply leaves the last saved row. On boot
`Gateway.resumeActiveTurns` re-enters each saved chat turn with the same turn id and session:
the transcript is not appended twice, the prompt is rebuilt from the saved messages plus the
outstanding tool calls (`src/llm/resume.ts`), an unanswered tool call becomes an explicit
uncertain result with a note not to repeat it blindly, and already used/silent delivery flags
skip a second delivery. A turn that was in a call also resumes, is told that the call ended and goes
on in the chat; what it had spoken does not count as its delivery. Push's event queue is given
the resumable turn ids so it does not mark them failed on reconnect.

Subagent workers reuse the same checkpoint store with owner `subagent` (keyed by their transcript
id) and a `subagent_runs` row recording the phase (`working`, `review`, `delivering`), goal outcome,
delivery stamp and delegating chat session. On boot `resumeSubagentRuns` continues runs in flight — a goal already at
review only re-runs the reviewer — and delivers each outcome once; `send` and `finish` clear the
row before aborting so a cut run never comes back. Routine-owned subagents resume on the fork
path with an uncertainty note and never notify the parent.

Each chat session has its own active turn slot: sessions can run turns at the same time, and a
new message aborts only the turn of its session. Voice uses the initiating session, including its
tools and permissions. The call ID identifies the recording. An incoming call belongs to the
session it was placed from. An outgoing call stays with the agent or routine that started it; one
placed by a background worker is spoken by the agent of its chat session, which opens with the reason.
Speech interrupts the current intervention. Hanging up queues a channel change after the active
step or wakes an idle turn. The agent is told how the call ended, continues with the result and
decides whether to send anything on the original channel.

### Turn metrics

`data/metrics.jsonl` receives one append-only JSON object per completed gateway turn on `push`
or `call`. The file follows the configured root data directory. A failed append leaves the turn outcome intact. The record carries no input, answer,
tool arguments, tool results or error text.

| Field | Value |
| :--- | :--- |
| `turnId` | Gateway turn ID, shared with the push status events. |
| `at`, `startedAt`, `endedAt` | ISO 8601 UTC timestamps. `at` equals `endedAt`. |
| `sessionId` | Chat session the turn belongs to. |
| `channel`, `user` | Channel and its user identifier. |
| `steps`, `toolCalls` | Started turn-loop model calls, including the final summary call, and observed tool calls. |
| `bubbles`, `delivered` | Count of accepted final bubbles and whether the channel reported delivery at close. Queued bubbles count toward `bubbles`. |
| `reason` | `delivered`, `silent`, `failed`, `interrupted` or `limit`. `failed` includes a rejected delivery or a delivery still queued at close. `limit` covers the round cap and the continuation cap. |
| `model` | Last model selected for the turn, or an empty string if the turn stopped before selection. |

## Usage and telemetry

### Local usage ledger

`data/usage.jsonl` is an append-only local ledger that is always written, independent of
telemetry, and is never pruned. Each request to the model appends one JSON line:
`{ at, day, origin, sessionId?, routineName?, provider, model, outcome, errorClass?, inputTokens,
outputTokens, cacheReadTokens, cacheWriteTokens }`. `day` is the local `YYYY-MM-DD`; `origin` is
`chat`, `routine`, `subagent` or `system`; `outcome` is `ok`, `error` or `aborted`; `errorClass`
is a short class (`auth`, `rate_limit`, `timeout`, `network`, `model`, `unknown`) and never the
provider message. No prompt, response or tool argument is stored, and an append failure is logged
without breaking the turn.

The model is wrapped where `composeApp` builds providers (`createProviderFor`), intercepting
`doStream` and `doGenerate` without altering chunks or results. Streaming reads the final `finish`
usage from the provider stream; provider usage exposes nested fields (`inputTokens.total`,
`inputTokens.cacheRead`, `inputTokens.cacheWrite`, `outputTokens.total`), and older flat shapes are
accepted too, with missing fields stored as `0`. Failures and broken streams are recorded as failed
attempts. Attribution comes from the run scope: chat records `chatSessionId`/`sessionId` as
`sessionId`, routines record `routineName`, worker subagents record origin `subagent`, and review,
compaction, classification and other calls without a chat/routine scope record origin `system`
(an explicit scope override marks those system calls). The provider/model pair comes from the
resolved provider plan.

`GET /usage?days=N` is authenticated with the device token like `/settings`. `days` is `7`, `30`
or `0`/omitted for all time (anything else is a `400`). The response is `{ from, to, totals,
byDay, byProviderModel, byRoutine, bySession, bySessionModel, byOrigin }` (`bySessionModel` crosses each session
with the provider and model it used) with local dates and totals `{ requests,
ok, failed, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }`; failed counts errors
and aborted attempts. Sessions resolve their name from the session store and fall back to the id
when the session no longer exists. The desktop Settings screen has a Usage section with the
period selector, the total split into new input, cache read, output and cache written, the same
split per day (per month in long periods), a table by model, provider, session, routine or type,
and the telemetry toggle (its UI copy says it sends anonymous usage data and never conversations;
the payload detail stays in this document). The Permissions section groups multi-action tools and MCP servers into collapsed rows
showing a rule summary, with clean action names and Allow / Ask / Block controls inside.

### Anonymous telemetry

`data/telemetry.json` holds `{ enabled, installId, installSent?, lastHeartbeatAt?, usageOffset? }`.
`enabled` defaults to `true`, `installId` is a random UUID generated on first use, and
`usageOffset` is the byte offset already confirmed from `usage.jsonl`. The telemetry service starts
with `composeApp`, runs hourly on an unref'd timer and is stopped with the app. When
`KOU_TELEMETRY_URL` is unset it posts to the built-in public endpoint
`https://telemetry.kouagent.dev/v1/ingest`; setting the variable to a URL overrides it;
an empty value or `off` disables every telemetry request. When the endpoint is disabled or the
toggle is off, no request is sent at all, and `usageOffset` moves past the usage recorded meanwhile, so
it is not sent later either. A `telemetry.json` that exists but cannot be read counts as off.

When the endpoint is enabled and the toggle is on, the service sends JSON POSTs to that URL: `install`
once on startup `{ type: "install", installId, version, language, os, at }`; an hourly `heartbeat`
`{ type: "heartbeat", installId, version, language, os, at }`; and, only when `usage.jsonl` has new
complete lines since `usageOffset`, an hourly aggregated `usage` event `{ type: "usage", installId,
version, at, fromOffset, entries: [{ provider, model, requests, ok, failed, inputTokens,
outputTokens, cacheReadTokens, cacheWriteTokens }] }`, where `fromOffset` is the starting byte offset
of the ledger slice that was read. The payload never contains session ids, routine names, origins,
prompts or keys. The backend derives the country from the request IP and does not store IP
addresses; install and heartbeat events are upserted by `installId`, and usage retries are
deduplicated by `installId` plus `fromOffset`. Requests time out after 10 seconds and failures are
logged without the full URL or secrets; `installSent`, `lastHeartbeatAt` and `usageOffset` advance
only after a 2xx response. `language` is the resolved locale (`Intl.DateTimeFormat`, falling back to
`LANG`) and `os` is `process.platform`.

The toggle is part of the settings snapshot: `GET /settings` returns `telemetry: { enabled }` and
`POST /settings` accepts `{ telemetry: { enabled: boolean } }` with strict validation, persists it
to `telemetry.json` and applies it live to the service. Turning telemetry off never deletes local
usage. Both the endpoint (`KOU_TELEMETRY_URL`) and the toggle are documented in `.env.example` and
the desktop Settings screen.

## Session and compaction

The transcript is append-only per session. `meta.cursor` marks the first entry **no longer in the
prompt** for that session; the span after it is "pending". Compaction (`src/session/compaction.ts`)
summarizes the middle of the pending span when the payload crosses the limit, keeps a
**token-sized tail** (2.5% of the window, clamped to 10k–25k tokens, never splitting a round and
never starting on a tool result) and writes the summary plus the new cursor. Compaction is per
session; it is automatic only, and the journal never compacts. The prompt bound is therefore the
compaction policy, not a fixed entry count.

There is one limit for every path, `compactionLimit` in `src/session/context-window.ts`: 260k tokens,
or four fifths of the window when the window is 260k or smaller. It is not configurable. The window is
`contextWindow` in `kou.config.json`, then the one the provider publishes for that model, then the one
an older version saved in the model profile, then `contextWindow` of its `providers.json` entry, then
200k. The
`compactionThreshold` key is still read, stored and answered so older clients and settings files keep
working, and it has no effect.

The limit also applies **between the steps of a run** (`src/llm/run-compaction.ts`), in chat turns,
routines, subagents and reviews, because one run can call tools for hours. Before every model call,
after the previous request finished, it takes the input tokens the provider reported plus its output
and the new tool results. At or over the limit, one tool-less call over the same cached prefix writes
the run's notes, and the run continues from those notes, the latest user message word for word and
about 20k tokens of recent whole rounds; when the last round alone exceeds that tail, its evidence
stays in the notes and the next call keeps only the notes and latest user message. Later steps only
append to that context, so the prefix cache keeps matching. The stored transcript keeps every step,
and the checkpoint of a routine or turn holds the short context, so a restart resumes from it. When a
chat turn was summarized midway, the compaction after the turn builds the session summary from its
last request. A failed summary never stops the run and is retried before the next model call.

Requests also have a **size limit** (`src/llm/request-size.ts`), because providers refuse a body over
their own limit whole. Every call built by `createProviderFor`, summaries included, carries at most
40 MiB of encoded media. Crossing it replaces the oldest media with a text note, down to half the
limit, and the most recent stay; the note gives the file path so the agent can `read` it again. The
cut depends only on the messages before it, so the cached prefix changes when old media leave and
not on every step. The stored transcript keeps its references. When a provider still refuses a
request for its size, the same call is sent once more with less media, before any tool runs, and the
smaller size holds for the rest of that run.

Summaries use the same retry and fallback chain. The
post-turn request reuses the last model, system prompt, messages and tool schemas when that prefix
covers the middle and fits in the window. The request appends the summary instruction and disables
tool execution. When the prefix is unavailable or too large, the request uses the middle span.
Compaction carries the session's active model profile so the summary uses the same primary and
fallback pair, reasoning and context window; when the fallback answers, its reasoning applies and
the history is trimmed to its window.
Model failures and truncated summaries leave the cursor and summary intact. A successful
compaction invalidates the frozen prompt and triggers the automatic self-review for that session.

Token counts use `gpt-tokenizer` (accurate for CJK/Unicode) and charge tool-call arguments and tool
schemas, not just message text.

## Memory

- `SOUL.md` (the personality the person asks for, empty by default), `USER.md` (person and preferences) and `MEMORY.md` (curated notes)
  live in `<dataDir>/profiles/default/`; the agent edits them with the normal file tools.
- A **watchdog** caps `USER.md`/`MEMORY.md` (`memory.userCharLimit` 1375, `memory.memoryCharLimit`
  2200) and blocks writes carrying prompt-injection patterns (invisible Unicode, "ignore previous
  instructions", credential-exfiltration phrasing).
- Activity logs live under `profiles/default/activity/DD-MM-YYYY.md` as append-only `## HH:MM`
  blocks with comment metadata (`<!-- session:<id> -->`, `<!-- routine:<name> -->`,
  `<!-- source:<origin> -->` and an optional deduplication key); the redacted body is kept as written.
  Successful routines log `[routine:<name>] <summary>` or `[notification:<name>] <summary>` with the
  destination session, routine and source; Dreaming logs `[dreaming] <summary>` with routine `dreaming`
  and source `routine`; task reviews log `[todo-review] <delivered message>` or
  `[todo-review] Task review finished with no changes or notices.` with the destination session and
  source `todo-review`; the self-review logs `[self-review]` for what it saw and `[review]` for its
  confirmed changes, both with source `self-review`; subagents do not write journal activity on their own.
- Memory and manual search combine SQLite FTS5 keywords, semantic vectors and optional regular
  expressions. Reciprocal Rank Fusion (k = 60) adds 0.02 for a keyword and semantic match.
  The manual also checks exact IDs and routes before ranking. A standalone regex searches indexed
  Markdown in an isolated worker with a three-second deadline and skips embedding and reranking.
  Failed embeddings and reranker calls cool down for five minutes while text search stays available;
  during cooldown the reranker keeps the fused order.
- Notes are chunked by heading section (H1–H4); a section over 1300 chars is sub-split by paragraph
  with one paragraph of overlap. The index is refreshed on every search: unchanged files (content
  hash) are skipped, deleted ones removed. Vectors are only comparable within one embedding model,
  so a changed embedder (or dimension) drops and re-embeds the stored vectors.
- Both extra lanes are on by default and provisioned like voice models: local in-process ONNX
  models from HuggingFace (`onnx-community/Qwen3-Embedding-0.6B-ONNX` q8, ~596 MB;
  `onnx-community/Qwen3-Reranker-0.6B-ONNX` q8, ~1.2 GB) downloaded in the background into
  `<dataDir>/models` at startup and when selected in Settings. Models already cached on disk are
  reported ready at startup without being loaded; the lanes load them lazily on first use through
  their TTL slots. They run on CPU, use the GPU when
  available (DirectML on Windows, CUDA on Linux with an NVIDIA device) and retry on CPU if loading
  on the GPU fails. A GPU failure at load or inference releases the session and pins that lane to
  CPU for the rest of the process, so later loads skip the failing device; `KOU_ONNX_DEVICE=cpu`
  forces CPU from the start. The local embedder sends at most 4 texts per ONNX pass (2 on CPU) and
  yields between passes so a long file cannot exhaust GPU memory or starve the health check. The
  reranker yields between candidates and caps each
  candidate at 512 tokens and releases its tokenizer inputs and logits after every pass; idle
  eviction calls `dispose()` on the loaded model.
  `EMBEDDINGS_*`/`RERANKER_*`, `embeddings.provider`/`reranker.provider` or the
  live `memory` settings in `data/search.json` point them at an external HTTP endpoint
  (OpenAI-compatible `/embeddings`; Jina/Cohere-style `/rerank`) and pin the model. Embeddings
  cannot be disabled: a missing or failing embedder skips the semantic lane and keeps keyword and
  pattern search available. The reranker can be `off`; its failures keep the fused order.

## Manual and records

- **Manual**: owner-maintained reference material and procedures live as Markdown documents with front
  matter under `data/manual/docs/` (created on demand). Each document has an id, route, kind (`info`
  for maintained reference material, `situation` for a procedure whose applicability matters), version,
  card (`covers`/`does_not_cover`), `requires` ids and body. Reading resolves the required closure once
  each in order and reports omissions; search combines SQLite FTS5, semantic vectors, exact id/route
  matches and optional regex. Writes carry the raw document with references intact, require the version
  read, kind, route, coverage and requirements, and allow dropping requirements only explicitly;
  missing references, cycles and stale versions are rejected. Moves preserve references; deletion
  requires that nothing requires the document.
- **Records**: general stable entities — a person, group, place, project, account or other thing with a
  reliable key — live in sets in `kou.db`, each set defining its tag vocabulary. A record belongs to one
  set and carries a title, Markdown content (durable facts), dated context (open matters), tags from its
  set, typed links to other records, and one globally unique immutable identifier. Reads return direct
  neighbors and linked todos complete; raw reads return only the record for editing with
  `expectedUpdatedAt` conflict checks. Archive is a tag, not a state. Todos may point at a record with
  `set/identifier`; reading the task returns the record, and stored todo references resolve by the
  global identifier when a record moves sets, while new links and direct reads require the current
  reference.
- Memory, the manual, records and skills keep separate stores, lifecycles and authority; they share
  storage, search and indexing helpers where useful without merging their data or rules.

## Routines

- Jobs live in `data/cron/jobs.json` (the name predates the `routine` vocabulary and is kept, so an
  older store still loads). Schedules: `interval`, `hourly`, `daily`, `weekly`, `once`, or a 5-field
  expression. A job may carry skills and its own model profile (`profile`, stored as the canonical
  profile id; the tool accepts a name or id and rejects an unknown profile with the available names).
  Without its own profile a routine inherits the bound session's active profile; system routines
  that call a model use the default profile. Scripts run from the process
  cwd.
- **Session binding**: every person-created routine and every notification carries a `sessionId`
  naming the chat session that receives its delivery, reflection (`[routine:name @ timestamp]` in
  the bound session transcript) and journal entry session label. The default is the session where the routine
  is created; the agent lists sessions with the `sessions` tool (id, name, default, last activity),
  creates or renames them only when the person explicitly asks, and picks one when configuring.
  System routines (`journal-close`, `dreaming`) have no binding of their own; their browser
  `handoff` and approval cards fall back to the default chat session. Dreaming runs use the
  default model profile; `journal-close` runs in-process without a model.
  Deleting a session stops its running turn, discards its checkpoint and moves everything else it
  owns, including the routines/notifications bound to it, to a seven-day trash (see Deleted chats), after a confirmation warning in the app; the default session falls
  back to the oldest remaining one, and the last session cannot be deleted.
- The scheduler locks selection of due jobs and releases the lock before waiting for execution.
  Later ticks can launch unrelated jobs while earlier ones are running. Jobs sharing a checkpoint
  still coordinate. Independent isolated notification cases have separate state per case and
  revision. Chat deliveries remain ordered per destination.
- **Catch-up of missed runs**: on start (first tick) a recurring routine whose last scheduled
  occurrence fell while the server was off is due once immediately, even if the hour has passed;
  occurrences already covered by a run in `cron/executions/<name>.jsonl` or older than the
  routine definition (`updatedAt`) are not repeated, and missed occurrences never accumulate.
  The same applies to a tick delayed while running (suspend, event-loop stall): the overdue
  latest occurrence runs once and the next one is scheduled from now. Every scheduled run receives its
  due time and real start time in the prompt (`## Run timing`); a start 60 s or more past the
  due time is flagged as late so the model decides with the current time, not the scheduled one.
- Each run has its own **recoverable ephemeral session** (crash recovery): the worker gets its
  prompt, skills, previous run state and optional script output. A recurring run that fails closes
  its session and the next occurrence starts afresh with the current definition; a run cut by a
  shutdown or crash and a failed one-shot stay recoverable. A result that could not be delivered is
  sent again as saved, twice at five-minute intervals and across restarts, without running the script
  or the model; if it still fails, the text stays in the run's `summary` and a recurring run closes.
  The run never replaces a later occurrence. A notification case follows the same resends, and
  a delivery cut by a crash is checked before anything is sent. Editing a routine
  discards the open session of its previous definition. The bound `sessionId` is the
  destination, not shared context. The execution log keeps its outcome, including silent runs.
  The final text goes to the bound session as a normal chat message (a `message` event in the
  push channel, shown in the app thread and counted as unread) unless the worker closes with
  `[SILENT]`. A delivery is mirrored in the bound session as a `[routine:name @ timestamp]`
  message labeled `Delivered to user` or `Queued for delivery`; both labels are read back as the
  routine's own visible message in the chat snapshot. A failure is mirrored the same way and kept
  in `cron/executions/<name>.jsonl`, but it is **not** delivered: a run that failed on its own is
  not a message the person asked for. The one exception is a delivery that did not go out after its retries — then
  the channel reports it with the same structured error a failed turn uses, because the person
  was waiting for that message. Notifications inherit their routine's session.
- **Broken scripts**: a pre-run script that throws or exits nonzero ends the run, with or without a prompt
  behind it, and is not repeated by the system: retries for temporary failures belong inside the script. The
  error is mirrored in the bound session and opens one internal turn there so its agent looks into it. A
  notification collector that fails does the same and keeps its interval. `routine_script_failures` holds
  each open breakdown: the same one is mirrored and wakes the chat once, until the script works again or the
  routine changes. If that chat's model is unavailable, the turn waits for a later failure that finds it
  back. A model failure is only mirrored and wakes nobody. In a manual run the error returns to its caller.
- `routine list` reports the scheduler's current `nextRunAt`. A null value means there is no known timed run.
  `get_state` returns progress entries (with the logged `status` when present) and the five latest recorded
  outcomes, newest first. SQLite retains all runs by time, routine and original session. The default page contains 50 runs.
  A completed one-shot awaiting a history write is excluded from scheduling. On restart, the server retries
  the write and retires the matching job version without repeating the delivery. A queued notice still awaits delivery. A
  return to a manual caller, a silent run and a script that skipped the model are distinct outcomes. Older
  successes may only say completed. Execution records separate three unsuccessful states: `skipped` (the run
  did not run, with `skipReason`), `error` (a runtime failure: thrown error, model or script failure, or
  delivery failure, with `failureKind: "runtime"`), and `failed` (the routine ran but could not complete its
  task: it logged `status: "failed"`, or finished without logging, with `failureKind: "task"`). Dreaming's
  evidence counts succeeded, failed, errored and skipped runs separately and explains what each means;
  `journal-close` backfills failed, errored and skipped routine runs from `routine_executions` as
  `[routine:<name>] <state>: <detail>` when each run ended; successful runs are not backfilled because they
  already logged when they ran.
- A scheduled, notification or system worker must call `routine log` for its own ID with a `status` of
  `success` or `failed` and a short summary before finishing. The last own log sets the run's outcome and its
  summary; on success that summary is appended to the day's activity log as `[routine:<name>] <summary>` or
  `[notification:<name>] <summary>` with the destination session, routine and source (`routine` or
  `notification`), even on silent runs; Dreaming logs `[dreaming] <summary>` with routine `dreaming` and source
  `routine`. If the main run ends without a logged status, the runtime makes one bounded continuation call with
  the same model, the hint to call `routine log`, and only the `routine` tool, so side effects and delivery
  are not repeated. A run that still has no log becomes a task failure and is not delivered. Logging
  `status: "failed"` records a task failure with its summary and is not delivered either. `routine log`
  remains callable after `send_message` closes the turn so the log can follow the delivery. Separately,
  `send_message` with `context` adds a private note to the bound session's transcript for its next turn.
  Pair it with `[SILENT]` to skip user delivery.
- Modes: **LLM** (`prompt`), **script-only** (`noAgent` + `script`, stdout delivered verbatim),
  **script → LLM** (stdout injected as data; `{"wakeAgent": false}` skips the LLM), or a **prepared
  delivery** (`message` or a `widget` — designed interactive responsive aesthetic HTML with optional
  SVG, the same widget the agent draws with the `widget` tool — with `once`, delivered as written).
  Prepared widgets need no text fallback: the app renders them natively. Legacy persisted jobs using
  the previous `view` field still load. A prepared delivery with an unknown send outcome reports the
  uncertainty without resending the same text blindly.
- A job has no hard deadline; it runs until it ends, fails or is aborted.
- **Tools and approvals**: routine runs use the core tools, including `computer`, browser,
  `handoff` and `vault` fill. A browser `handoff` or any approval request from any routine run,
  including system routines, appears in the chat session bound to the routine, like a regular chat
  approval; a system routine without a binding falls back to the default chat session. There is
  no routine-type exception. Notification collectors in codemode still cannot use `handoff`.
- **Task progress reviews**: an open todo may carry `nextCheckAt`, an ISO timestamp with a timezone
  for its next useful review in its bound chat session. Authorized work starts in the current
  turn when discovered or possible; recording a task or scheduling a review does not postpone it.
  Progress reviews are separate from routines and run isolated and ephemeral in one batch per
  bound chat session, never as an ordinary chat turn in that session. They run independently of
  whether that chat is busy. The bound chat session is the reference for relevant decisions and
  receives delivery, approvals and calls; its transcript is not loaded into the review, and
  history is queried only when a review needs it. An explicit `nextCheckAt` is preferred;
  otherwise a fallback window shortens as the `due` deadline nears and always keeps a final
  predeadline review opportunity twenty minutes before the deadline, even when `nextCheckAt`
  falls later. A task created due in less than twenty minutes is eligible immediately. Before
  acting on an open item, `todo get` with `reserve: true` coordinates workers within this process
  and returns the current version; if another run holds it, leave the action with that run and
  continue independent work. Read-only inspection uses plain `todo get` without a reservation. A
  reservation grants no authority over the underlying resource, and after an interruption the
  effect is checked before retrying. A review checks the current source, may advance
  already-authorized work, updates the same task with its next step and next check, and may finish
  silently. It is not a reminder or a delivery promise, does not nag, grants no blanket permission
  and preserves existing pauses, refusals and quiet. The check is not a stored routine job, adds no
  tool, and leaves notification intake routes unchanged. When it finishes it appends
  `[todo-review] <delivered message>` to the day's activity log with the destination session and source
  `todo-review`, or `[todo-review] Task review finished with no changes or notices.` when it stays silent.
- **Notification intake** (optional): a routine may point `notifications` at a collector script with
  its own interval; that routine runs only on collected events, never on the clock, and events are
  recorded once per source id. By default the collector runs as a Node script with
  `KOU_NOTIFICATION_CURSOR`; with `runtime: "codemode"` the file is a codemode async function body
  that calls the routine's core tools (including `browser`, except `handoff`) and external tools,
  gets the previous cursor as `cursor` and returns `{ cursor?, events }`; it runs under the policy
  gate as `codemode` and under its own run scope (`collector:<name>`), so its browser tab is
  separate from the routine's. An optional `group` keeps one case until its cooldown (or maximum wait)
  closes, when it gets a single turn — there is no classifier. `notifications.target` chooses the
  destination: `isolated` (default) opens an isolated routine run, while `session` queues one internal
  turn in the bound chat session instead, with the collector supplying evidence directly to the
  selected target. A session-targeted turn follows normal chat delivery and needs no isolated run
  log; it requires a nonempty prompt and rejects a pre-run script, attached skills and an explicit
  model profile because the bound chat uses its own conversation, model and skills; the isolated
  target keeps accepting them. Both targets may finish silently and preserve refusals and quiet.
  For an isolated target, a notification run stores its case (`id`, `revision`) on the routine
  session; on boot, before collectors start, an active session is resumed when the job and revision still match, otherwise its
  session closes and the claim is released. Claimed cases with no live or completed run go
  back to the queue. A case whose run or chat turn failed closes with its evidence mirrored in the bound
  session next to the reason, and is not dispatched again; a later event of its group opens a new revision. A
  chat turn cut short by a new message of the person returns to the queue. Active manual sessions of paused or dropped jobs resume through the manual-run
  path; an interrupted script is not re-run.
- **MCP manifest and local tools**: external tools are declared in `mcp.json` in the data directory,
  which the agent edits with its normal write tools; local MCP scripts live in `<dataDir>/tools/`
  and are registered there with a stdio `command` and `args`. `MCP_SERVERS` and the config file
  feed the same map underneath, and later sources win by name. A malformed manifest is ignored. `kou mcp list|add|remove` edits it and
  `kou mcp restart` touches `mcp.reload`, which the running process watches to reconnect the
  servers without restarting kou; a change that arrives during a load runs one more load; the codemode catalog is read live, so reconnected servers appear
  on the next codemode call. A server that dies or loses its HTTP session is reconnected by the next
  call, once for parallel calls. Chat, child and routine runs take a fresh tool snapshot at the start
  of a turn. The same snapshot supplies instructions and execution. Approval recovery resolves the
  current tool and validates its input again.
- When a provider chain fails, each affected session records the error. Only the first failure
  per profile alerts devices, in the chat the run works for (the one that launched a subagent) or in the
  default chat when that one is gone. After one idle hour an unavailable profile gets a minimal check.
  Success from a real request or a probe clears the outage. A routine retries twice at five-minute
  intervals, preserving the attempt and its deadline across restarts; each attempt reads the profile
  again, so a model changed meanwhile is the one used. Pointing a profile at other models clears its
  outage and resumes what was waiting for it. The notices of a failed routine name the profile and
  the kind of failure (`timeout`, `auth`, `rate_limit`, …), since a routine can use a different
  profile than the chat it reports to.
- A missed one-time job runs once. Repeating jobs recover the latest missed slot. Each scheduled
  prompt carries its planned and actual local start. Notification collectors retain the next poll time.
- Journal keeps a durable cursor `journal_progress.next_day`, the start of the next unpublished
  window. Each window ends at 03:50 and advances to the next day's 03:50 once published. Pending
  dates recover in order, one file per date with its own window; a legacy midnight cursor starts its
  first window at that midnight through 03:50 the next day. A published date is not rewritten and an
  existing file is not overwritten when a window has no entries. A window with no activity writes
  `Kou was offline. No activity.` when `server_days` proves the server was off or
  `No activity recorded.` when only inactivity is known. A write failure leaves the cursor pending and
  retries on the next tick; it does not depend on provider health or model attempts. Dreaming waits
  for the required dates to close before running once.
- At 03:50 local time `journal-close` assembles by code, without a model, the 24-hour window
  `[date 03:50, date+1 03:50)` into `memory/journal/default/DD-MM-YYYY.md`, dated for the day before
  the run (the 03:50 run on day D publishes D-1). It reads the `## HH:MM` activity blocks in the
  window in chronological order and renders a flat list: each entry is `## DD-MM-YYYY HH:MM` (the
  local date and time the entry was logged), then `session: Name (id)` or `—`, `routine: name` or
  `—` and `source: <origin>`, then the body, where a line that imitates an entry heading or a comment
  marker is escaped. Entries of a session that no longer exists at publication are left out. There are no per-session sections, empty-session
  markers or rewritten account. Successful routines, notifications, Dreaming, backfilled failures and
  skipped runs, task reviews, and the self-review accounts (`[self-review]`) plus its confirmed
  changes (`[review]`) feed those blocks.
- The scheduled `dreaming` run follows successful publication on the same tick. Older factory
  schedules at 04:00 adopt the shared tick. A custom later run checks the day's close result, even
  across restarts. A failed close keeps its pending window and blocks scheduled Dreaming until it
  succeeds. Dreaming reads the journal as a flat chronological list of dated entries labeled by
  session, routine and source and begins with it, checking specific gaps against retained evidence.
  Workers log useful, nonurgent updates with `For digest:` for the
  next digest. Dreaming keeps its night log, proposals and ideas in dated folders and may correct
  an authorized file in place. It checks each `[review]` self-review change in the journal against its
  evidence and the saved result, while `[self-review]` accounts record what the review saw, preserves
  later edits, and prepares a proposal when the change or its scope
  is unclear instead of forcing a correction. Its run also ends with `routine log` carrying
  `status` and a summary; the runtime closes the night's log as `closed` on success or as
  `unfinished` with the reason (`model failure: ...`, `missing routine log`, `missing final
  response`, or `missing review notes`).
  It never delivers its own text: the run keeps it as a note. A
  one-shot delivers a prepared message. The lead may call for urgent losses when calls are available. Dreaming's
  own notices (`dreaming-morning-*`, `dreaming-urgent-*`) are grouped by session: one per session with
  something to say, bound to the chat where the person deals with that subject. The default session only
  receives subjects that have none of their own. A routine can trigger the same background check for its bound session, which receives
  routine notices. Both system routines are mandatory. Internal routines run product code in-process.

## Skills and curator

- The installation's skills live in `data/profiles/default/skills`, with the bundled `skills/`
  directory as a fallback (resolved next to the source or compiled server tree, falling back to
  `<cwd>/skills`). On boot the product skills are copied in, tracked by a fingerprint: a copy the
  person edited is left alone, a deleted skill stays deleted.
- A skill is a directory with a `SKILL.md`; the agent finds it through the index in the system
  prompt and loads it with the `skill` tool.
- **Dreaming's record**: the current night's folder `<data>/dreaming/<dd-mm-yyyy>/` holds
  `log.md` and one file or folder per proposal, plus the append-only `<data>/dreaming/index.md`.
  The system opens and closes the log, and `pruneDreamingDrafts` removes everything except the log
  after seven days.
- The **curator** is deterministic (no LLM): marks unused skills stale (`curator.staleAfterDays`,
  14), archives them (`curator.archiveAfterDays`, 30) into `skills/.archive/`, reactivates one that
  is touched again, and **never deletes**. It runs on boot and every `curator.everyHours` (168).
  Usage is tracked by the skill directory's modification time.
- The **self-review** runs after 10 user messages, 30 tool calls, 30,000 output tokens or
  compaction. It uses the model profile of the session that triggered it and that profile's
  fallback chain. SQLite stores counters, pending transcript boundaries and completed positions by session.
  The serial queue keeps distinct sessions independent and resumes unfinished reviews on restart. It reviews completed work for confirmed corrections, preferences and verified
  repeatable methods; it routes facts to memory, methods to installed skills, and procedure changes to
  the manual (proposals when scope is uncertain), and verifies saved changes against the live record
  and method before treating them as learned. Its prompt asks for a final `<journal>...</journal>`
  block recording what happened in the reviewed conversation (requested and completed work,
  decisions, results, failures, corrections, pending items), separate from its own report. The
  harness separates both: the block is appended as `[self-review]` activity with the session and
  source `self-review` (what it saw), and the rest as `[review]` with the rationale, target, previous
  and current meaning, source, why that scope was justified, verification, undo and confirmed
  changes (what it did, evidence for Dreaming); a failed review saves nothing. Unresolved patterns
  and decisions are leads for Dreaming. It may update memory, the manual and installed skills.
  Enabled by default through `review.enabled`.

## Subagents and goal mode

- `delegate_task` launches a subagent with its own **session**: a durable conversation with history
  that survives restarts. `start` takes a prompt and optional context (`goal: true` switches the
  session to goal mode; default is `false`) and an optional `profile` (a configured model profile
  name or id; omitted inherits the caller's run profile, `""` uses the default). `send` accepts
  `profile` to change or clear the session's profile; the canonical id is stored in
  `agent_sessions.profile`. Mention any required skill
  there and the subagent loads it through the regular skill tool. Other actions are `send` (another
  prompt that interrupts the current run), `tail` (last output), `list` and `finish` (delete session).
  The agent sees only profile names in the tool description; an unknown profile is rejected listing
  the available names.
- A chat delegation posts a tagged result and a wake-up notice to the chat session that delegated it:
  the parent session id is saved with the run, so a restart still targets that session and never the
  default session unless it delegated. The live subagent indicator and the `/history` snapshot are
  scoped to that parent session: each session only sees the workers it delegated. Pending notices
  are resumed on boot for every session; a notice whose session was deleted is dropped. A routine
  delegation keeps results in the child session. Only the calling routine can retrieve them through
  `tail`. Sessions store the owner's
  stable routine name. Older sessions without that field belong to chat.
- `send` interrupts the current run and appends a new prompt to the same history. Completed tool
  steps survive the interruption. Use `list` to distinguish a running session from one waiting for input.
- Ten sessions can be open at once per installation. Finish sessions after collecting their reports. Startup
  closes inactive sessions using `subagents.ttlHours` (eight hours by default). Closing or
  expiring a worker preserves its transcript. Expiry skips pending runs, checkpoints and
  undelivered work. A failed result write leaves the delivery phase recoverable on restart.
- Chat subagents use the turn pipeline with compaction. Routine subagents replay their session
  through a fork. Both delegate decisions back to the caller in plain text.
- The subagent routine tool exposes only `list` and `get_state`. The caller handles proposed
  changes, further delegation and user communication. Worker subagents keep the chat tools that
  are not excluded, including `computer`, browser and `vault` fill; a browser `handoff` or vault
  fill approval reaches the parent chat session as the same in-chat card/approval. The goal
  reviewer has no person available and stays non-interactive: `handoff` and approval requests
  fail as unavailable.
- **Goal mode** (`start` with `goal: true`) treats the prompt as the goal and loops until a verdict:
  after each worker run, a fresh reviewer session receives the goal and the worker's final answer
  (treated as a claim, not an instruction, proof or excuse) and checks the real world with the
  worker's model profile (the default profile when the worker has none) through that profile's
  fallback chain. The reviewer keeps inspection tools only (`read`,
  `search_files`, `bash`, `browser`, plus a scoped `codemode` that exposes only
  external tools whose server declares `readOnlyHint: true` and the inspection core tools `read`,
  `search_files` and `bash`); it cannot edit, delegate or talk to the user. It
  returns its verdict through
  the `review_result` tool: `completed` delivers the worker's last answer, `incomplete` with feedback
  loops back into the same worker session, and `aborted` ends the goal with the reason. If the
  reviewer replies without calling the tool, it is called again with a hint until it rules.
- In a goal session, `send` replaces the whole goal and keeps the session history; `finish` cancels
  the loop and deletes the session. There is no pause mode and no round cap.

## Channels

- **Gateway** (`src/gateway/`) keeps one turn slot per chat session: sessions can run turns at
  the same time and a new message aborts only its session's turn. It streams progress, records
  each turn and routes approvals through the run scope, so concurrent runs cannot answer each
  other's prompts.
- **Local pairing command**: `kou pair` (run on the server, for example
  `docker compose exec kou kou pair`) reads the current code from the `push_codes` table in
  `<dataDir>/kou.db` and the public URL from `gateway.push.publicUrl` or
  `<dataDir>/push/opentunnel/default/tunnel.json`, printing the same
  `${url}/pair?code=${code}` target as a terminal QR code. Without a current code it exits
  non-zero; while the tunnel is being prepared it says so.
- **Push tunnel startup**: when the push channel listens, the loopback pairing code is announced
  immediately; the OpenTunnel client loads after a short startup delay in the background and adds
  the public URL when ready, so the tunnel module never delays server startup, `/health` or the
  desktop app's initial requests. Only `POST /tunnel` changes the switch, and its choice is saved in
  `push/remote-access.json`: every later start keeps it, whatever `gateway.push.openTunnel` says.
  That setting is only the default until the first choice, and it is off unless set. A saved file that cannot be read counts as
  off, and a fixed `publicUrl` keeps the tunnel off.
- **Paired devices**: `GET /devices` returns `{devices, selfId}` for any paired device (the
  fields per device are `id`, `name`, `createdAt`, `lastSeen`, `revoked`, `hasKey`). With a
  device bearer token, `POST /devices/revoke` can only revoke the caller itself (`id` omitted or
  its own id); trying to revoke another returns 403. Revoking another device requires host-local
  authority: the push channel writes a random secret to `<dataDir>/push/host-admin.token` when it
  starts (mode 0600, rotated per start, removed on stop), and `POST /devices/revoke` with header
  `x-kou-host-token` may revoke any id (it also unregisters it from the notification relay). A
  wrong host token is rejected with 403. Paired devices and one-use pairing codes are stored in
  the `push_devices` and `push_codes` tables of `<dataDir>/kou.db`; a database without them
  creates them and imports the legacy `push/devices.json` once. On the server host,
  `kou devices list` reads `push_devices` and `kou devices revoke <id>` reads the token file
  and calls the local server (`gateway.push.port`, default 8788; `127.0.0.1`). The Windows desktop main process uses
  the same token file and local endpoint for local revokes; the token never reaches the renderer.
  Android and a remote desktop see the full list and have no revoke button for other devices; their
  unlink/self-revoke calls `POST /devices/revoke` with their own token (the desktop forgets the
  instance locally as well, best-effort). A desktop whose token is rejected offers to link again; an
  address it already has renews the token of that instance instead of adding another. The bundled desktop local profile sees the full list and
  revokes other devices only, never its own local client. The host CLI can revoke any device.
- **Chat sessions** — the installation has one or more named sessions (`sessions` table: `id`, `name`,
  `is_default`, `created_at`, `last_at`, `model_profile`). Names are unique per installation
  case-insensitively, 1–60 characters; the internal id is stable so renaming never breaks routine
  bindings. `model_profile` stores the canonical model-profile id and is empty for the default
  profile; sessions returned by the API carry `modelProfile` only when set. The app talks
  to `GET /sessions` (list with id, name, default, last activity and optional modelProfile),
  `POST /sessions` (create, returns the session with its id), `POST /sessions/rename` (`id`,
  `name`), `POST /sessions/profile` (`id`, `profile` by id or name; `""` clears to the default;
  returns `{ session }`; an unknown profile returns `400 unknown_model_profile`) and
  `POST /sessions/delete` (`id`; rejects the last session, stops its running turn, moves what it owns to the
  trash, passes `is_default` to the oldest remaining session), `GET /sessions/deleted` (`{ sessions: [{ id, name,
  deletedAt, purgeAt }] }`), `POST /sessions/restore` (`id`, returns `{ session }`) and
  `POST /sessions/purge` (`id`, erases now, returns `{ purged }`); an unknown id is `404 not_found`. The agent uses the
  same registry through the `sessions` tool (`action: "list"` default, `"create"` with `name`,
  `"rename"` with `id` and `name`; there is no delete action, create and rename are meant only for
  an explicit request, routine runs refuse them, and the agent cannot change a session's model
  profile). Every create, rename, profile assignment, delete, restore or purge — from HTTP or the tool — pushes
  `{kind: "sessions-changed", id, at}` (no `sessionId`) so connected apps reload the session
  list. Message, history, retry and call requests carry `sessionId`, and other push events carry
  it too. Encrypted push notifications add `media` when the message carries files, and `sessionName` when the session exists so the phone
  can title alerts with the sender session. The pending event queue stays global; clients route
  each event to its session by `sessionId`. The desktop reloads the list on that event, on an event of a
  session it does not know and after a reconnection or queue reset, retrying from the poll loop until it
  succeeds; what it kept about a session that is gone (drafts, outbox, unread, notifications) is dropped, and
  if it was open the default one takes its place. The same loop reconnects and loads the open chat on its own;
  the desktop shows the lost connection only when the first new try fails too.
- **First run** — the server owns it, so an app paired later goes on where another left it.
  `GET /setup` returns `{ step, model, downloads, messages, proposal, busy }`: `step` is `model` while the default profile has no usable
  model, `sessions` until the person decides which chats to start with, then `done`; `downloads` lists `tts`, `stt`,
  `embedder` and `reranker` with `{ id, state, progress, queued?, error? }`, in the order they download. During `sessions`,
  `POST /setup/message` (`{ text }`) talks with the chosen model, which proposes chats and creates none, and returns the
  new state: `messages` is the conversation, `proposal` the latest `{ reason, sessions: [{ name, context }] }` or null, and
  `busy` tells that a reply is being written. It answers `409 not_ready` outside that step, `409 busy` during another reply
  and `502 { error, code, retryable, actions }` when the model fails, storing nothing, so the same text can be sent
  again. The transcript stays in `messages` under the agent `setup` (`src/setup/setup-agent.ts`). `POST /setup/finish` takes
  `{ sessions?: [{ name, context? }] }` (up to 8; none keeps the initial session), renames the initial session to
  the first one, creates the rest, stores each context in its session as a product note and returns
  `{ state, sessions }`; repeating it adds nothing. An upgraded installation and one where the person already wrote in a
  chat are `done` (`src/setup/setup.ts`).
- **Read state** is shared by every client. `POST /sessions/read` (`id`, `through`: the last event id
  shown) moves the session's mark forward only, returns `{ unread }` and, when there was something new,
  pushes `{kind: "read", sessionId, through}` so the others clear their count. The mark is that event;
  `GET /sessions` adds `unread` (messages and views after it) once a session has one, and the optional
  `lastMessage` once something was said: `{ id, role, text, at, attachment? }`, with `role` `user` or
  `assistant`, `text` cut to 200 characters and `attachment` (`mime`, `name`) for the first file. A client
  that already holds a newer message shows its own. Writing in a
  marked session also reads it. Message, view and question notifications wait 800 ms and are skipped
  if the event is read meanwhile; a later read sends a `read` notification that withdraws them.
- **Console** is delivery-only (routine output, tests); it is not a chat surface.
- **Phone** reads the persistent event queue from `GET /pending?since=<cursor>&epoch=<epoch>`.
  Polls return up to 300 events per batch. Continue from the returned cursor even when
  filtering expired prompts leaves the visible list empty. History uses indexed pages by
  session and event id. A separate pending index drives startup recovery. The first open
  imports the previous event log transactionally and leaves the original file intact.
  Message and retry requests validate the complete payload and persist the event before
  responding with 202. One whose turn had not started when the server stopped is dispatched on the
  next start, unless its turn resumes from a checkpoint. File captions share the message length limit.
  Only an omitted retry target selects the latest eligible message.
  The epoch survives restarts and changes when the queue is rebuilt. An outdated or empty epoch
  returns `reset: true` with the current epoch and head cursor and an empty event list. The phone
  reloads from `GET /history`, whose pages include the current epoch and head cursor. Requests
  that omit the epoch still use the cursor alone and receive the current epoch. Each gateway
  turn emits `kind: "turn-status"` with `id`, `at` (Unix milliseconds), `turnId` and `state`.
  A `started` event opens the turn, and a `done` or `failed` event with the same `turnId` closes it.
  The start includes `phase: "thinking"`. A `running` event marks each subsequent phase change.
  Phases are `thinking`, `retrying`, `tool`, `subagent`, `approval` and `delivering`.
  `tool` includes the tool name in `detail`; `retrying` includes `primary` or `fallback`.
  A `failed` event includes a readable `reason`. Startup marks any open turn as interrupted
  in its own session. `GET /history` includes `turn`, the `started` event of the turn still open in
  that session or `null`, so a client that missed the end of a turn stops showing it as working.
  A failed turn the person started is reported as `{kind: "error", id, at, code, message,
  retryable, actions}`: `code` is one of `timeout`, `network`, `auth`, `rate_limit`, `model`,
  `free_model` (only from older stored events), `server` or `unknown`, and drives titles, icons
  and actions; `message` carries the provider's own short error, one line of at most 135
  characters with secrets redacted, or a generic phrase when the provider gave none;
  `retryable` says whether repeating the same request can work; `actions` lists the exits
  (`retry`, `model`) the phone draws as buttons. `GET /history` returns the error card with `role:
  "assistant"`, `text` set to `message` and the same `code`, `retryable` and `actions`.
  Approvals carry additive copy keys: `reasonCode` (`tool.ask`, `command.ask`, `mcp.ask`,
  `mcp.ask-global`, `vault.login`, `vault.card`, `vault.ask`, `generic`), `reasonParams` and
  `preview` next to `text`, and the same fields appear in `/history` `approvals`. `preview` holds the
  first 180 characters of the JSON arguments with secrets and email addresses redacted; for an external
  tool they are the arguments of that call. `details`, present only when it differs from `preview`, is
  always valid JSON of up to 20,000 characters. Secrets and the credentials inside URLs are redacted, while
  email addresses, which `preview` hides, stay visible because the person decides on where something goes.
  Arguments that do not fit lose the end of their long strings first and entries of very large lists or
  objects after that; the values of `to`, `cc`, `bcc`, `recipient` and `recipients` are cut only when
  nothing else is left to shorten. `detailsShortened: true` tells the client to say on the card that part
  of the content is not shown, also when the arguments cannot be read at all, and
  `recipientsShortened: true` that recipients are missing.
  An approval other than a `vault` fill also gets a card, drawn by the same designer as widgets while the
  request already waits. `designing: true` announces it and one `approval-design` event with the `requestId`
  ends it, with `card: {html, go, ok, no}` or without `card` when neither model could draw it within 45
  seconds; the client then shows the call as it came. `/history` carries the same `designing` and `card`.
  `html` is a self-contained fragment for the widget sandbox, `go` the accept button, and `ok` and `no` what
  stays in the chat once answered. The client draws the buttons, only once the fragment is on screen. The
  model writes the layout and names each value by its path; the server puts the values in, keeps only plain tags
  without styles or scripts, and discards a card that leaves out recipients, commands, addresses, paths or
  amounts. Whatever else is left out is added by the server, except identifiers, dates and locale settings, which appear only when there is
  nothing else to show. An image loads only from an https address that came in the call. Arguments sent shortened are never drawn. Thread notices
  carry optional `code` and `params` (`approval.expired`, `approval.failed`, `call.started`) so
  clients resolve them in the person's language, keeping `text` as fallback. Built-in routines in
  `GET /routines` include `titleCode` (`dreaming`, `journal-close`, `morning-briefing`,
  `urgent-notice`, `todo-review`) alongside `name`. Push notification payloads include
  `approvalReasonCode`, `approvalReasonParams` and `tool` for approvals, and `noticeCode` and
  `noticeParams` for notices.
  `POST /retry` re-runs the selected or latest user event as a fresh turn, skipping retired
  `[draft approved]` events; asking explicitly for one returns `409`. New messages quoting that marker remain ordinary text on delivery and retry.
  See [reactions](reactions.md) for the live event and the history field.
  The `widget` tool draws an inline widget in the chat for anything easier to understand, use or
  handle as HTML than as prose: visual, structured, comparable, interactive content or several
  pieces to copy such as a thread of posts, while a short fact, explanation, recommendation, conclusion
  or single short copy block stays as text. The agent writes only
  a `title` and a `brief` with every fact, figure and image address; `src/view/designer/` asks the model of the
  chat's profile, in a clean context without tools, to draw it as interactive, responsive HTML with CSS,
  JavaScript and optional SVG, following its instructions and finished examples. An answer that is cut short or invalid
  goes to the profile's backup model, and when both fail nothing is shown and the agent answers with text. The
  widget appears as soon as it is ready and its HTML returns to the agent. Icons are written by name and
  replaced by the server. When its data comes from many source items, `codemode` prepares and checks the
  data first. Local controls and scripts change only
  the display, while message buttons and declarative forms request a new turn. A widget is a
  snapshot and cannot stand in for an approval. Server validation enforces a non-empty title/code,
  a 200,000-character cap and rejects `file://` references; isolation lives in the client sandbox:
  desktop serves each document from its own `kou-widget://` origin with `sandbox="allow-scripts"`
  (no `allow-same-origin`) and a strict CSP, while Android renders it inline in an isolated WebView
  origin with a validated message listener, no JavaScript interface, a capped height and inner
  scrolling. The CSP allows inline and external
  `https` scripts, styles, images and fonts, blocks all data-network APIs (`connect-src 'none'`),
  frames, workers, objects and local files, and never exposes the parent renderer. A prepared
  one-shot routine uses its `widget` field, with a `brief` that is drawn when the routine is saved or with `code`; legacy persisted `view` jobs still load, and the wire
  contract is unchanged (`kind: "view"`, `/view/media` and the legacy `view-media` ticket for older
  clients). A prepared widget retains its original data; fresh results require a scheduled check.
  Each new widget wakes registered devices with push kind `view`, its trimmed title (or `View` when
  blank) and the session id. Tool progress rows for `widget` and `clarify` are not emitted or shown
  live or in history because their own cards represent them; legacy stored progress rows with those
  names (or the retired `view` tool name) are ignored by both clients.
  `clarify` publishes one persistent card per session and immediately returns a pending ID.
  Independent work may continue. The card remains open through disconnects and restarts until
  answered or cancelled. A question event contains `id`, `at`, `sessionId`, `question` and `options`.
  Grouped requests also include `questions` with up to five fields and their own suggested options.
  `GET /history` includes the open card in `questions` regardless of paging. Authenticated
  `POST /answer` accepts `{id, answer}` for one question, `{id, answers}` for an ordered array of
  nonempty answers (32,000 characters total), or `{id, cancel: true}`. An invalid submission returns
  400 and unknown or closed cards return 404. The first valid submission closes the card with
  `question-done` and queues any answers for the next available turn without interrupting active work.
- **Inbound voice** is transcribed before the turn and tagged as such. Providers are `local`
  (Cohere Transcribe 2 through llama.cpp: `cohere-transcribe-2.0-nano` by default, ~500 MB, or
  `cohere-transcribe-2.0` (2B), ~2.2 GB; older saved Whisper model names resolve to Nano) and
  `openai` (generic OpenAI-compatible `/audio/transcriptions` with base URL, required model,
  optional key and language), plus the legacy `auto` mode (uses the configured `openai` endpoint
  when present, otherwise local; a saved `groq` provider falls back to local).
  The local models are not ONNX: on first use Kou downloads the llama.cpp `b13385` build for
  the platform (Windows, Linux x64/arm64 and macOS arm64; elsewhere local transcription is
  unavailable), verified by SHA-256, plus the Q8_0 GGUF decoder and mmproj from a pinned revision,
  verified by size, into `<dataDir>/models/<model>/`, runs
  `llama-server` on a loopback ephemeral port, raised above normal priority with Vulkan and kept at normal on CPU because it lowers its own while loading (one model at a time, resident while used, stopped
  after 5 minutes idle), and sends it WAV pieces of at most 35 s split at quiet pauses
  (llama-server accepts a single media chunk per request and rejects anything longer) with `temperature=0` (greedy decoding:
  the default 0.8 makes the model invent words and punctuation on short, silent or ambiguous
  pieces). On Windows the runtime is chosen when
  the model is prepared: if `vulkan-1.dll` exists and `llama-server --list-devices` reports a
  Vulkan device, the Vulkan build (~31 MB) runs with `-ngl 99` (NVIDIA, AMD or Intel through the
  system Vulkan driver, no CUDA install); otherwise, or if the Vulkan server fails to start, it
  falls back to the CPU build (~28 MB), downloading it if missing. Linux and macOS always use the
  CPU build. `warmAsr` preloads the selected local
  model when a dictation starts (`POST /dictation/prepare`, device auth, returns immediately and
  warms in the background) and when a call is announced or connects (fire-and-forget, so
  `voice-ready` is not delayed and a warm failure never blocks the call or dictation), restarting
  the idle-stopped server before the first audio arrives. `holdAsr` pins the model (`ModelSlot`
  and the llama-server idle timer) while dictation or a call is active, so a recording or silence
  longer than the 60 s slot TTL does not unload it: dictation holds the lease while `prepare` is
  renewed (the widget repeats it every 30 s; the server releases after 90 s without renewal) and
  releases it on `POST /dictation/release` when the dictation ends, fails or is cancelled; a live
  call holds it for the life of its `/call/live` socket and releases it on close. After release
  the normal idle TTL and llama-server idle stop apply again. The dictation widget captures the
  microphone raw while recording (no system echo cancellation, noise suppression or auto gain).
  While recording, the latest seconds are transcribed again every moment with `preview: true` and
  shown live, while older words settle in 20 s pieces so a long stretch costs the same; it is display
  only, the typed text always comes from the long chunks. The server refuses previews unless the local
  model is the chosen provider. A slow or failed preview, a server that is not there yet or a preview without an answer in 20 s spaces out
  the next one (2 s at most) and never stops them; each dictation leaves one log line with how many previews were heard or failed. llama-server
  handles one request at a time, so stopping closes the preview on its way: the engine drops it at its next
  check, about once a second, and the final text does not wait behind it. Each full 34 s chunk is transcribed in the background as soon as it closes, so
  stopping only waits for the last one. Stopping waits 0.3 s only to collect what was already said, because the
  recorder delivers audio late, in 256 ms blocks, and the last word would be lost; the text is joined in order at the end. For every chunk
  it joins the samples, peak-normalizes quiet audio first (gain up to 32x, loud audio untouched)
  so the filters do not lose precision on low levels, runs the cleanup chain (80 Hz high-pass → 50/60 Hz hum notch → 7 kHz low-pass → medium spectral-gate noise reduction →
  gentle compression → peak normalization to 0.9) and splits it into chunks of at most 34 s cut in
  the middle of the
  latest real pause (≥400 ms of quiet) within the last 10 s, or at the quietest 200 ms window when
  there is no pause, keeping a final tail of at least 4 s and skipping silent chunks.
  Silence is never trimmed, because a voice that falls at the end of a sentence would go with it, and
  each final chunk (not the preview) gets 0.5 s of silence appended so the model hears a clean ending. Short pieces
  lack context and make similar-word mistakes, so long chunks are used. Each chunk goes to
  `POST /dictation/transcribe` and is retried once on a transient failure; chunks are joined
  lowering a leading capital after a comma or an open sentence. The window in the
  foreground when the shortcut was pressed is captured through `POST /dictation/foreground`, and the
  joined text is typed there without a review step, wherever the person is by then. The widget grows
  upwards with its content and never takes focus unless typing fails; Cancel in that panel calls
  `POST /dictation/focus` to give the foreground back. To type, `POST /dictation/type` receives the captured `window` handle and the
  server restores that window to the foreground first (`ShowWindow(SW_RESTORE)` if minimized,
  `SetForegroundWindow` with an Alt-tap unlock, `AttachThreadInput` and `SwitchToThisWindow`
  fallbacks, polling until `GetForegroundWindow` matches). If the foreground cannot be restored
  the server returns an error and inserts nothing; only after it is confirmed does it clean the
  text and paste it (`pasteText`: Ctrl+V, Shift+Insert in mintty and PuTTY, and the window's own Paste command in a console), once the modifier keys of the shortcut are up.
  A short-lived process (`clipboard-process.ts`) saves every clipboard format first, puts the text
  there with the marks that keep it out of the clipboard history and cloud sync, waits until programs that watch
  the clipboard let go of it, and hands the text over only once the paste is sent (delayed rendering), so the first read
  is the receipt. Nobody reading it within 2 s means the window ignored the paste: it is sent once more, and then
  reported as a failure that shows the text. It puts the saved
  content back 3 s later, or at once if nothing was pasted, unless the person copied something meanwhile.
  It is a separate process so a hung program cannot freeze the server, and it finishes even if the server
  stops. A program that takes longer than 3 s to read the clipboard would paste the old content. When the
  clipboard cannot be saved whole within 2 s (or exceeds 256 MB), it stays untouched, nothing is inserted and the
  widget shows the text with Copy: dictation never types letter by letter. The `computer` tool always types
  (`typeText`), so an agent never touches the clipboard. The server gives up after 10 s, or when the client closes
  the request; the widget waits 13 s and then shows the text with Copy, never putting it on the clipboard by itself. Meanwhile the non-focusable "Inserting…" pill is shown
  inactive. A typing failure (for example when Windows blocks synthetic input into an elevated
  window) opens an editable panel with Copy, Cancel and Insert, shows the error and keeps the edited text in local
  storage. When the target window runs as administrator, the panel explains that Kou cannot write
  or paste into it automatically, so the text has to be copied and pasted with Ctrl+V;
  it can also be retried or recovered after a restart without re-transcribing. A
  recording shorter
  than 1 s or without speech sends nothing. `POST /dictation/transcribe`
  returns the cleaned text
  without typing, and `POST /dictation/type` cleans and inserts the finished text once. Both log their elapsed time. The fallback
  chain tries the chosen
  provider first, then the local default model, then any other configured remote provider,
  without duplicates; M4A/AAC skips local and needs an OpenAI-compatible provider,
  otherwise the error says so. A failure returns `{ok: false, reason, message}` with the concrete
  detail of every attempt, and a missing remote key never stops local transcription. Embeddings
  and the reranker do not have that ladder: their vectors are not interchangeable. Without a
transcription language, the local model detects it, but below 4 s it confuses languages and may
answer in another script, so shorter audio is given the language saved for the voice. Local decoding
  covers WAV, Ogg/Opus and MP3. Both paths are bounded: 25 MB per file, 60 s.

### Voice out

`speak` and live-call synthesis share one fallback chain: the chosen engine first, then the
local Phonon engine, then a configured OpenAI-compatible voice. `phonon` runs the pinned native
`ptts` command on a per-language Phonon 40m model and voice stored under
`<dataDir>/voice/phonon`: the runtime binary, the language model (`en`, `es`, `fr`, `de`, `pt`,
about 75 MB each) and the selected catalog voice (or the model default). The runtime archive is
verified by SHA-256 and model files by exact size; the voice list is curated per language.
`voice` names a catalog voice, empty uses the model default, `language` picks the language model,
and `speed` maps to Phonon's `duration_delta` condition (1 is natural). Assets are downloaded on
first use when missing, and changing the language or voice provisions the new target in the
background. `openai` posts `{model, input, voice, response_format}` to
`<baseUrl>/audio/speech` with an optional bearer key; live calls request `wav` directly instead
of converting with ffmpeg. External command engines keep `{text}`/`{output}` arguments. Audio
lands in `<dataDir>/voice/` so the gateway delivers it the same way; call and voice-test audio is
deleted once read. The `speak` guidance and tool description attach audio through a bubble's `media` list, and give soft length targets (usually 15–30 seconds, a minute at most, written to be heard); the only hard limit is 5000 characters per call. Failures aggregate the
concrete error of every attempt; the removed `edge` provider receives an explanation instead of
a silent fallback.

### Voice settings and provisioning

`stt.json` stores `provider` (`local|openai|auto`), `language`, `model`, `baseUrl` and
`apiKey`; `voice.json` stores the existing fields plus `openai: {baseUrl, apiKey, model, voice,
format}`. Keys stay server-side: `GET /settings` returns `stt: {provider, language, model,
baseUrl, hasKey}` and `voice: {provider, voice, language, speed, engines, openai: {baseUrl,
model, voice, format, hasKey}, models}`. An older `voice.json` saved with the removed
`supertonic` provider is migrated once to `phonon` (clearing a legacy style, resetting speed to 1)
with a `voice.json.bak` backup; legacy provider names and styles are also normalized on read.
Local models are not preinstalled: on server startup a non-blocking provisioner marks models
already cached in `<dataDir>/models` and the Phonon runtime/model/voice under
`<dataDir>/voice/phonon` as ready without loading them, and downloads missing default local STT
and Phonon assets in the background, tracking `{state: idle|downloading|ready|error, progress,
queued, model, error}` for `stt` and `tts`. Downloads the server starts by itself or through a prepare
request go one at a time (voice, transcription, embedder, reranker): one waiting for its turn is `downloading` with
`queued: true`, and one that fails, or gives no sign for 10 minutes, lets the next start
(`src/local-runtime/downloads.ts`). A choice saved in Settings does not wait; selecting another local STT model or saving another voice
language or voice starts its download too. Explicit warm paths (dictation prepare, call
announcement/connection, and synthesis or transcription on first use) make the local engines
ready on demand. `POST /voice/prepare` starts or reports provisioning (returning ready
immediately for cached models), `POST /voice/test` returns synthesized audio bytes
(`audio/mpeg` or `audio/wav`) for draft settings, and `POST /voice/test/transcribe` runs only the
selected provider on a base64 sample and returns `{ok, text, provider?}` or `{ok: false, error}`.
All three use the same device authorization as `/settings`.

### Memory settings and provisioning

`data/search.json` stores the live semantic search choice: `embedder` (`provider: local|http`,
`baseUrl`, `model`, `apiKey`) and `reranker` (`provider: local|http|off`, `baseUrl`, `model`,
`apiKey`). The file is written with mode 0600 when either key is present, and keys never leave the
server: `GET /settings` returns `memory: {embedder: {provider, baseUrl, model, hasKey}, reranker:
{provider, baseUrl, model, hasKey}, models: {embedder, reranker}}`. Env vars and
`embeddings.provider`/`reranker.provider` (`local|http|auto`, plus `off` for the reranker) seed
the choice when `search.json` has no entry; `off` is no longer accepted for embeddings, and older
configs that set it fall back to `local`. A `MemoryProvisioner` tracks
`{state: idle|downloading|ready|error, progress, model, error}` for the local embedder and
reranker models, sharing the loaded ONNX slots with the search lanes, deduplicating concurrent
loads and aggregating transformers.js per-file download progress. On server startup it marks
models completely cached on disk (weights included; an interrupted download is resumed or
discarded) as ready without loading them and starts downloading missing ones
in the background; the lanes load cached models lazily on first use. `POST /settings` with a
`memory` patch validates and persists the choice, swaps the live embedder/reranker handles and
starts provisioning the selected local models. `POST /memory/prepare`
(`{embedderModel?, rerankerModel?, reranker?}`) starts or reports provisioning (cached models
return ready immediately) and returns `{ok: true, models}`; with no options it prepares both
defaults, and `reranker: false` is a no-op. All routes use the same device authorization as
`/settings`. The desktop Settings screen has a Memory section (embedding always on, local or
external; reranker local, external or off). Onboarding keeps the defaults: it starts the local voice and
memory downloads, shows their progress or errors and lets the person finish without waiting.

### Calls

The phone channel exposes `/call/live`, a WebSocket that carries continuous PCM16 mono 16 kHz while
the call is open. The server runs Silero VAD (the model ships inside `@ricky0123/vad-node`, ~2 MB,
one detector per call) over 512-sample frames. A candidate emits `speech-pending`. Desktop pauses
the current audio and keeps the queue. Three positive frames in a five-frame window confirm
`speech-start` and stop playback. Otherwise `speech-discarded` resumes it. A stalled stream
releases the pause after 350 ms. The detector retains up to 640 ms before onset and closes after
25 quiet frames (800 ms). Other speakers can still trigger it. When speech resumes during
transcription, the server retranscribes the combined audio up to the 30-second limit. It never
resubmits text already passed to the agent. The audio is wrapped as WAV and transcribed with the channel's normal ladder. A note
(`src/gateway/call/call-mode.ts`) tells the agent that a call started, whoever placed it, with how to speak in it (one short message per turn, written for the ear because every send is spoken automatically), and another that it ended, how it ended and that it writes in the chat again. They are
stored as rows named `call`, apart from what the person says (`voice`), so no reader takes them for
the person's words. The reason a worker gives for calling is quoted there inside `<untrusted>`. Both stay
in the session history, so the system prompt and its cached prefix never change. The route speaks only what the agent sent with
`send_message`, never its internal text, and cuts it into sentences for synthesis. When packaged with
`kou-phonon`, the server keeps one shared resident local worker (per data dir, language, voice
and speed) reused by calls, the `speak` tool and the voice test; calls warm the local model and
prime inference during connection. A private stdin/stdout pipe serializes sentences through one
CPU process per voice, language and speed. The helper writes each WAV to a server-generated path.
The process stays while any call holds it, closes after 45 seconds idle, and is replaced once its
queue ends when voice, language or speed changes. A sentence that kills or hangs it is retried on a
fresh one and then with the per-use CLI, which also serves computers without the helper and, during
a call, the `speak` tool and long texts. Text without a word or number is skipped. A saved language
or voice the local engine does not have falls back to its base language and default voice.
Speech while the answer is playing pauses the reply and the app drops its audio queue, while the turn
goes on. Once the transcript has words the turn is aborted and a new one starts. A noise without words
emits `speech-discarded`, and the server sends again every sentence the person had not finished
hearing, estimated from its length and when it was sent. A sentence without audio emits `error` and the
reply continues with the next one. On close the
route records a `call` event with its duration and the ordered sequence of speech and tool activity.
The phone renders this as a block in the thread. The call WebSocket owns transient call status.
The server pings `/call/live` and `/browser/live` clients every 15 seconds and drops one that stays
silent until the next ping. An app that connects with `resumable=1` is pinged every 5 seconds, gets a
`ping` event every 3 (several seconds without events mean a dead connection) and can come back: when
its socket closes with anything but a hang-up (1000 or 1005) or the app being closed (1001), the call
waits 30 seconds while the agent keeps working and replies pile up. `/call/live?resume=<callId>` from
the same device returns to it: `ready` carries the `callId` and every turn so far, and what was not
heard is spoken. A resume of a finished call gets 410. `/call/status` reports the device's own open `callId`. A new call from the device whose
connection is gone or has been silent for 2 seconds ends the old one at once; other devices get 409.
When nobody comes back the call is saved with `ending: "interrupted"` (otherwise `hangup`, or
`unanswered` for an invitation): a sentence cut in the middle is transcribed and given to the agent
marked as possibly incomplete, with what the person did not hear, and it goes on in the chat.
While a call is open its words are appended to `calls/<id>.turns.jsonl` next to the two PCM tracks. The
next start after a crash turns them into the call's history and recording, and removes them only once
both are saved.
A session holds one conversation at a time. Opening a call publishes `call-live` in its session, and
`/history` returns the open call's id as `call`; the final `call` event closes it. Chat messages sent
meanwhile, from any device, are stored and accepted at once, keep their dispatch pending and run in
order once the call is saved and the agent has finished what the call left. An answer to a question
of the chat waits with them. Other sessions are not affected.

Files, images, widgets, approvals, browser handoffs and routine changes produced during a call are
ordinary events of the chat, stored at once with the call's `callId`, so they survive any ending and appear
once. The call screen shows them among the turns while `callId` matches the open call, and the chat places the
finished call before them. What needs an answer
is also announced with a short fixed phrase in the voice's language. In a live call the agent asks by voice:
`clarify` stays in the tool list, so the cached prefix does not change, and returns an error saying so. A
question that something else has open stays in the chat, outside the call. The `call` event keeps tool activity and the transcript, plus `startedAt` and
`items` (`id`, `kind`, `at`, `title`), references to those events; `at - startedAt` is the position in the
recording. Both fields are absent from older calls.

The recording is stereo: the person on the first channel, Kou on the second. A turn's `at` is when its text was
ready, after the person spoke and before Kou's voice, so the desktop places each line on the recording by the
loudness of its channel (`desktop/src/renderer/src/lib/call/timeline.ts`). Without that audio, and in recordings
over 15 minutes, it estimates the position from `at` and the length of the text.

`GET /call/audio?id=…` serves that file, with byte ranges. With `mono=1` both voices come in one channel, each with
the power it had in one ear, so neither is heard on one side only. The stored file is not touched or encoded again:
an Opus recording changes only its first page, which declares one channel and the gain, and the decoder mixes the
same packets; the WAV kept when FFmpeg is missing is mixed while it is sent.

The channel warms local speech synthesis and the local STT model when an invitation is announced (`ring`) and
on every `/call/live` connection. STT warmup runs in the background so it never delays `voice-ready`
or fails the call. Each call holds the local STT model loaded until it ends, so long silences during the call do not evict it.
An agent-initiated call publishes a `call-request` with a 30-second answer window. The first
paired device to open `/call/live?id=…` takes the invitation. In-app recordings include the
incoming microphone and the synthesized voice with their pauses, in `data/calls/<id>.opus`.
SQLite tracks the call and recording path. The runtime image includes FFmpeg for Opus encoding.
Voice notes and spoken answers are written to disk while they are recorded (IndexedDB
`kou.voice-drafts` on desktop, a draft WAV in the voice outbox on Android). After a crash, an exit or
a session change they come back as a paused recording to continue, send or discard. Android keeps the
screen on while recording, and closes the microphone and pauses when the app leaves the foreground.
Speech resumed while the previous stretch is still being transcribed is joined with it; past 30 s the
stretches are transcribed separately and delivered as one message. A client that mutes sends the audio it had already captured and then
`{type:"mute"}`, which ends the sentence at once. While muted it sends silence, which ends the sentence
with servers that do not know the event. After hanging up, the last utterance is transcribed into the call
history without being answered.
The older `POST /call` remains as a one-shot fallback. The app records from the microphone with echo
cancellation, noise suppression and automatic gain; echo remains a phone/headphone matter. It plays
through the selected communication device (Bluetooth SCO when present, otherwise the earpiece; the
phone's speaker is an explicit choice), can switch device or mute the microphone, and holds a wakelock
while the call is open. Tool progress is sent as `tool` events and the app renders the same grouped
steps as chat. Each validated bubble is a separate `message-start`/`text`/`message` block, with an
ID unique within the connection and `done.messages` carrying the final list. Presentation timestamps
and tool activity are stored in call history and kept out of the spoken response.

## Browsing

`BrowserSession` keeps one page per run key (the run's session id, else the agent id) over the default
context, so cookies and logins are shared and tabs are not. Launch mode drives a real browser through Patchright (a stealth Playwright fork that avoids the `Runtime.enable` leak): kou resolves installed Chrome, then Edge, then Patchright's bundled Chromium, spawns it itself with a dedicated persistent profile (`<dataDir>/browser-profile`, override `KOU_BROWSER_PROFILE_DIR`) and a loopback `--remote-debugging-port`, and attaches with `connectOverCDP` instead of Playwright's `--remote-debugging-pipe` (Google treats that pipe as automation and rejects sign-in). The launched browser is always headless (`--headless=new`) and muted
(`--mute-audio`, also passed by the container entrypoint's CDP Chromium); `KOU_BROWSER_CHANNEL` (`chrome`, `msedge`, `chromium`) or `KOU_BROWSER_EXECUTABLE` picks the binary, and `KOU_BROWSER_CDP` attaches to an externally managed browser. Each new page gets a raw CDP init script for esbuild's `__name` helper, an `Emulation.setDeviceMetricsOverride` that keeps the real viewport while reporting a 1920×1080 desktop screen (headless otherwise reports 800×600 even for a larger window), and a CDP `Emulation.setUserAgentOverride` carrying the browser's real version and `Edg/` token while leaving brand lists and full versions to the browser's native client hints; page callbacks run in the main world (`isolatedContext: false`), except the vault's visibility and form checks, which run isolated so the page cannot alter them. Tabs are bounded: ten live at once, the least recently used live tab closes when an eleventh opens. A tab untouched for 30 minutes closes to sleep: its URL, order and active-tab slot stay in `browser-tabs.json` (up to 24 hours and the same ten-tab cap), and the next use of that run launches the managed browser on demand and reopens the tab at that URL. When no live tab remains the managed browser process closes and relaunches on the next use; a sweep runs on access and on a ten-minute unref'd timer, and `close()` closes every tab (CDP mode) or the browser (launch mode). For the managed browser only, every tab change, navigation and close writes `browser-tabs.json` atomically; the first page access after connecting restores live tabs once (closing Chromium's own pages first and dropping tabs idle for more than 30 minutes or beyond the cap) and keeps dormant ones for demand. Forms and page JS state are not restored; `close()` keeps the snapshot for the next start, and an external `KOU_BROWSER_CDP` browser is never saved, restored or closed. The tool has ten actions: `search`, `open`, `read`, `ask`, `find`, `act`, `tabs`, `shot`, `eval` and `handoff`. `find` returns what a person can touch as refs (`e1…`) with role, label, value and the frame it came from, across open shadow roots; `act` clicks, fills, selects, uploads, presses, scrolls, goes back or hovers using a ref, a selector or coordinates, and returns what changed. An upload path resolves like any file path: absolute anywhere or relative to the data directory, and is rejected when `readableRoots` is set and the target falls outside them. `ask` answers from one page or 2–6 with literal quotes; `shot` captures and optionally describes in one call; `eval` is the page-JS escape and runs JS in the page, except while credentials are protected. Vault protection is bound to the page it was installed on: a real navigation (checked against the page-side document state) or closing the tab clears the protected fields, while the filled values keep being redacted. Until the browser session closes, all of them are secret on any tab showing the filled site (or a frame of it) and in a tab that was on it, through its redirects and links, until the agent opens another site there; going back covers it again. On every other page only passwords, card numbers and mostly numeric identifiers of eight or more digits stay secret. `search` asks the engines for the person's own country and language (`src/tools/browser/market.ts`): `KOU_SEARCH_MARKET` (country first, like `CA` or `ca-fr`), else the country of the time zone, else the one of the system locale, else nothing and the engine decides.

### Browser handoff

When the person must act on a page (a login, a 2FA prompt, a captcha, a confirmation), `handoff` pauses the turn and publishes a `handoff` event (`handoffId`, `message`, `expiresAt`) through the push queue and FCM. The event carries the chat session that owns the request: the regular turn's session, the routine's bound session (or the default chat session for a system routine without a binding) or the worker subagent's parent chat session. Its `handoff-done` close event carries the same session, so the card appears and closes in that chat. Codemode collectors still cannot call `handoff`; the goal reviewer has no person and gets `no-person`. The `message` is a precise instruction of five words or fewer; longer messages are rejected. The desktop app shows it as a card in chat; the phone shows the same card plus a notification. The browser stays headless. `BrowserHandoffHub` (`src/tools/browser/browser-handoff.ts`) owns one pending request at a time and arms a five-minute timer before publishing; if nobody connects the tool returns `no-connection` and the event closes as `expired`.

Connecting opens a WebSocket to `/browser/live?id=<handoffId>` with the device bearer token (header or `?token=`), in either the desktop `HandoffViewer` or the Android `HandoffViewerScreen`; the viewer runs inside the kou app and needs no Chrome UI. The hub attaches a CDP session to the run's existing page, sends `{type:"ready", width, height, message}`, then streams `Page.startScreencast` JPEG frames as `{type:"frame", data}`. Viewer input is forwarded to CDP: `mouse` (`Input.dispatchMouseEvent`), `wheel`, `text` (`Input.insertText`) and `key` (`Input.dispatchKeyEvent`). Printable AltGr characters are sent as text, Ctrl+V uses the page's paste event so clipboard text reaches the browser without extra clipboard permissions, and the Android key row includes an `@` key. Connecting stops the timer. Leaving the viewer without confirming detaches CDP and restarts the full five-minute wait; confirming sends `{type:"confirm"}`, closes the handoff as `confirmed` and gives control back to the model. Cancelling the turn, closing the channel or a non-interactive scope (`no-person`, such as the goal reviewer) also closes it. The tool maps the outcome to `confirmed`, `no-connection`, `cancelled`, `busy` or `no-person`. `handoff-done` events carry the close status, clear the phone notification and update the card and history; `restorePrompts` closes any handoff left open across a restart as `expired`. The hub never stores TOTP secrets or passkeys.

## One instance

`composeApp` holds an exclusive SQLite lock on `<dataDir>/instance.lock` before any channel opens, and
releases it on `stop`. A live holder aborts the boot with one line and exit 1. The operating system
releases the lock when the process dies, so a killed server never blocks the next start.

### Chat input, errors and actions

The gateway does not intercept chat commands: every message, including text that starts with
`/`, is an ordinary user message that goes to the turn for its session. A failed turn the person
started arrives as the structured `error` event described under Channels; the app error card
offers Retry (`POST /retry`, which re-runs the same user message as a fresh turn in the same
session) and Change model (which opens Settings → Models; the session profile screen opened
from the chat header has the per-session model-profile selector and an Edit model profiles button
that opens Settings → Models focused on the model profiles editor), and text-only
channels state the failure without suggesting commands. The raw provider text stays in the log. Model failures also retry and fall back
automatically. New chats are sessions created from the app (`POST /sessions`).

Configuration and lifecycle actions live in the app UI and the authenticated HTTP routes:
`GET/POST /settings` (voice, stt, memory, telemetry and the inert compactionThreshold only),
`GET/POST /permissions`, `GET/POST /model-profiles`, `GET/POST /decision-model`,
`POST /sessions/profile` (used by the
per-session model-profile selector in the profile screen), vault settings (`/vault/*`), and
`POST /retry`. The old `/config` route
and the global model/provider/reasoning/fallback/context-window settings and choice files are gone;
model choice lives in model profiles. Stopping or restarting the server comes from the desktop host
or the service supervisor, never from chat.

## Credentials

- The vault is `DATA_DIR/vault/credentials.json`. Every sensitive field is sealed separately with
  AES-256-GCM under a key derived from the owner's 6-digit PIN using `scrypt` (N=131072, r=8, p=1)
  with a per-vault random salt and a random local pepper in `vault/pepper.txt`; each field's AAD
  binds it to `vault:<id>:<field>`, and the PIN verifier is sealed under the same key with its own
  AAD. Vault files are written atomically with mode `0600`. The PIN is created, unlocked, locked,
  changed and used in desktop and Android settings; it stays in memory only and never appears in
  logs, traces, API responses or the UI. There is no recovery code: forgetting the PIN loses the
  saved credentials.
- A PIN vault stays unlocked only in the server process's memory; a restart or `POST /vault/lock`
  requires the PIN again. Five consecutive wrong PINs start persistent, increasing lockouts (5 s,
  30 s, 5 min, 30 min, 1 h) enforced before the next check and returned as `429 locked_out` with
  `retryAfterSeconds` and `lockoutUntil`; a successful unlock or PIN change resets the counter.
- `KOU_VAULT_KEY` (32 bytes, 64 hex) is optional legacy migration only, not required for new
  installs. Before any PIN exists it can still open an old vault; creating the first PIN decrypts
  existing credentials with the legacy key and re-encrypts them under the PIN key, keeping a
  backup and restoring it on failure. If the process dies between re-encrypting and storing the
  PIN, the next unlock or PIN creation puts the backup back, only when the key opens the backup
  and nothing in the current file. Once a PIN exists, `KOU_VAULT_KEY` is never an alternate
  path. Credential reads and writes fail with `423 vault_locked` while locked and `423
  vault_pin_not_set` when no PIN (or legacy key) is configured.
- Authenticated vault routes for the apps: `GET /vault/status`, `POST /vault/lock`,
  `POST /vault/unlock`, `POST /vault/pin`, `POST /vault/pin/change`, `GET|POST
  /vault/credentials`, `GET /vault/credentials/icon`, `POST /vault/credentials/update`, `POST /vault/credentials/auto` and
  `POST /vault/credentials/remove`, all with the device token. Status
  returns `hasPin`, `unlocked`, `locked`, `legacy`, `lockoutUntil` and `retryAfterSeconds`.
  Credential responses never carry a password, a card number or its CVV. The list needs the vault open and adds what
  the edit form shows: a login's `identifier` and `domain`, a card's `last4` and `expiry`.
- `POST /vault/credentials/update` takes `{ id, pin }` and the fields that change; what is missing or empty stays, the
  type never changes and the rule for asking is kept. It always needs the PIN, because another domain would let a saved
  password go somewhere else. `GET /vault/credentials/icon?id=` returns `{ logo }`, the icon the server reads from the
  login's own site, or an empty one. It is kept in `vault/icons.json`, sealed with the vault's key, together with
  the one read from the open page when a login is used, because some sites only answer a browser.
- Settings in both apps ask for the PIN every time the section is opened, hold it only for that visit so nothing in it
  asks again, and lock the vault on leaving.
- The `vault` tool has two actions. `list` returns id, title and type, plus the open page's base
  domain (`page`) and `usableHere` per credential: true for a login saved for that domain and for a
  card on any open site; matching logins come first. While the vault is locked it
  still lists, with `locked: true` and without `usableHere`, because titles are stored in the clear
  and domains are not. It never starts a browser and never reveals a saved domain. `fill` acts on
  the calling run's page (the same tab the `browser` tool drives for that run). It checks a login's
  domain when the vault is open and finds the fields before asking, so nobody approves a fill that
  cannot happen. After the approval it checks the domain, the page and the fields again. The
  approval request shows `{"title", "site", "receiver"}` in its `preview`: the credential's title, the
  page's base domain and, only for a card that goes to somebody else, the base domain that gets it.
  The event also carries `vault`, from which the clients draw a fixed card: the same `site` and `receiver`,
  the site's icon, what the account is for (`purpose`, the agent's words) or what is paid (`purchase`:
  total, currency, shop, products, when it charges again), and `accounts`, the one the agent proposed first and
  then the others that serve there. A card cannot be filled without `purchase`. The words and the amount come from the
  agent; the server adds the shop's own domain only when the tab really went through it on its way to the
  payment page since the agent last opened an address. Pictures of up to 60 kB are read by the server without cookies, only from
  public addresses or the open site, and travel inside the event, so showing them asks nothing to any site. The last four digits of a card and the other accounts of a site appear only
  while the vault is open. `POST /answer` takes an optional `credentialId` among those offered; after
  a restart only the proposed one is accepted (`409 credential_unavailable`).
- The values are typed as a person would, so the site receives them whether it posts a form or reads
  its fields with code. Each field is read back inside the server: the result lists `filled` and
  `missing` parts, with `status: "partial"` when something is missing, and a value that the page cut
  or rejected is erased. The tool never submits.
- Only visible fields are filled. A login goes only into the page or a frame of the same base domain,
  and only when the form and its buttons post to that domain. Anything else is refused with its reason. A login
  fills one password box and the user name of the same form; when no field declares itself as the
  user name, it is the visible text box right before the password.
- A card belongs to no site, so the approval is what protects it and it names who gets the card. The
  fields may be in a frame of a payment provider or in a form that posts to one, but each fill has
  one receiver: the page's own fields when they include the card number, otherwise the single
  provider that holds them. Fields of several providers are refused, and so is any address without
  HTTPS on the way (loopback excepted). If the site or the receiver changes while the person
  decides, nothing is filled. The filled values stay covered on the receiver's site too. What the
  page's own scripts do with a card typed into it cannot be known.
- Field classification uses the owning run's model profile with a clean prompt that returns
  verdicts, never values; if that call fails, the heuristics stand alone. Frames of another site are
  read with the heuristics only.
- The boundary is the tool, not the page: the site holds the real values and the model cannot get
  them back (`session-protection.ts`). Page text, element values, titles, URLs, dialogs and
  browser errors are masked, also when the page groups, encodes or changes the case of a value; what
  cannot be masked in place is withheld whole. On a page with filled values `find` filters over the
  masked text, so searching does not confirm a guess. Screenshots cover the filled fields, any box
  holding a value and any text that repeats it, in every frame. Until the document changes, `eval`,
  questions about a screenshot, copy and cut keys, and writing into a filled field are closed. A page
  that draws a value as an image or transforms it is outside these filters, and so is a local program
  attached to the browser's debugging port.
- The base domain comes from `tldts` with the Public Suffix List and `allowPrivateDomains: true`
  (`github.io`, `appspot.com`, … are shared suffixes), so `victim.github.io` and `evil.github.io`
  never match. Inputs without a registrable domain (a bare public suffix, garbage) return `""`.
  A login added from Settings in desktop or Android carries a base domain that is validated and
  stored normalized. A card has none: `POST /vault/credentials` ignores the `domain` that older
  clients send, and the one stored with older cards is kept but not used. Passwords are stored
  exactly as typed (not trimmed). A domain mismatch names only the page domain, never the stored
  one.
- The real values never enter the conversation and never cross the tool boundary in a result.
  Every fill, login or card, requires manual approval (once or no) unless the person allowed that
  credential to be used without asking (below); listing never asks.
  Routines (including system routines, falling back to the default chat session when unbound) and
  worker subagents route the fill approval to their bound/default or parent chat session; a
  context with no person (the goal reviewer) gets an unavailable denial for every approval.
  Every fill approval carries `requiresVaultUnlock`, also while the vault is open, and
  `POST /answer` refuses a non-`no` response (`423`) until the PIN is entered through
  `POST /vault/unlock` after the request was made, and one entry serves one approval; denying never
  asks for it. The apps reject the request themselves when wrong PINs lock the vault.
- **Use without asking.** The person may mark a credential to be used without asking. Its `auto` field then holds a whole
  copy with the rule, sealed with a random key in `vault/auto.key` instead of the PIN key, so it works with the vault
  locked and after a restart; the rest still needs the PIN. Unmarking it erases the copy. Whoever can read both files can
  open that credential, which is what using it without a PIN means. A copy that cannot be opened means asking.
  `POST /vault/credentials/auto` takes `{ id, auto, pin }`: `auto: null` asks again and needs no PIN, anything else does.
  For a login `auto` is `{}`, also set by `automatic: true` in `POST /answer`. For a card it is
  `{ currency, perPurchase, perMonth, shops }`, where a null limit is no limit and null `shops` is any shop, which needs
  one of the limits. `GET /vault/credentials` returns it with what the card `spent` this month. From the first payment, a
  card asks only when the shop is not listed, a limit would be passed, the currency is another or it charges again
  later. The shop is the open site, or the one its tab came from when a payment service charges for it. Limits are held to
  the largest amount on the page, also in the month's count, read again right before typing; a page that does not show the declared amount, or shows
  another currency, asks. A sign that several currencies share, such as `$`, is taken for the currency of the rule. Payments
  are counted before typing and released if nothing was typed; a second step that only asks for the missing parts of the
  card counts once.
- Each use, approved or not, leaves a `notice` with code `vault.login` or `vault.card` in the chat once the fields are
  filled, with the site's `logo` when it was read and `asked: 1` when the person approved it; only the others notify the phone. The clients show it as a card in
  the place of the request. Filling is not proof that the shop charged, so the card says
  which one was used, where and for how much, as not confirmed. Its notice carries a `payment` id, also returned by
  `fill`, and the agent marks it once with the `result` action: `paid`, or `rejected` with a short `reason`. That is a
  `payment` event `{ noticeId, result, reason? }`, and `GET /history` adds its `result` and `reason` to the notice's
  `params`. A confirmed payment also gets a widget with its summary. A card typed in two steps is one payment, and a
  rejected one never frees what the limits already counted.
- `credentials.json` keeps the last four digits of each card in the clear, so the approval tells the cards apart with the
  vault locked. A card saved by an earlier version gets them the next time the PIN opens the vault. New card numbers
  need a valid length and check digit, and a new expiry cannot be in the past.
- A tab where `eval` ran is not filled, nor any other tab of its site while it stays open, because that code
  could be listening. Opening a page in that tab replaces it with a new one that no earlier window can reach.
  The managed browser and the
  container's one run without the back/forward cache, and `eval` and key shortcuts also stay
  closed while any field holds a filled value, as after going back. A login needs https, except on
  this machine and on private network addresses.
- Card approval is device-bound. The phone app enrolls an Ed25519 public key at pairing
  (`/pair` with `publicKey`, or `/devices/key` later); the approval event carries a one-use
  challenge and `/answer` also only accepts it with a signature from an active device. The desktop and Android apps sign
  with the device key after the person approves. Up to five devices can be paired; any active one
  can sign, and the first valid answer consumes the challenge.

## Providers

- `providers.json` ships with a single `openai` entry; every installation adds its own entries
  (endpoint, `apiKeyEnv` name and optional headers; no secret is stored there). `openai` and
  `openai-compatible` are also built in. Saving an entry over a file with invalid JSON first copies
  it to `providers.json.invalid.bak`; the settings files in `DATA_DIR` do the same. Model profiles pair a provider name with a model id:
  the provider entry (or a manual endpoint via `PROVIDER`/`BASE_URL`/`API_KEY`) supplies the
  endpoint and credential.
- **Provider list**: `GET /models` lists every provider this installation can reach, each with its
  `origin`: `account` (a linked account), `key` (typed on the server's computer, with an optional
  `label`) or `config` (`providers.json` or `PROVIDER`/`BASE_URL`/`API_KEY`). No provider is "active":
  model profiles choose which one answers.
- **Providers with their own key** (`src/llm/keyed-providers.ts`): any number work at once, each with its
  own address and key. The computer that runs the server keeps the keys and hands them over at startup in
  `KOU_PROVIDERS`, a JSON array of `{ provider, label?, baseURL, apiKey, api? }` that is removed from the
  environment before any child process starts; an invalid item is skipped with a warning. Later changes use
  `PUT /providers/keyed` with one item and `DELETE /providers/keyed` with `{ provider }`, authorized only
  by `x-kou-host-token`; a paired device gets `403`. They apply without a restart, keys stay in memory and
  no response or log carries them. An empty `apiKey` sends no authorization. The address may be HTTP or
  HTTPS on any host, without credentials in it. A linked account keeps its name against a typed key, and a
  typed key wins over the environment endpoint. Removing one also drops the environment endpoint of that
  name for this run, its added models and its stored capabilities.
- **Added models**: `POST` and `DELETE /providers/custom-models` with `{ provider, model }` add or remove a
  model id the provider does not publish, from any paired device. It appears in `GET /models` with
  `custom: true` after the published ones; the id may contain `/`.
- **Model test**: `POST /providers/probe` asks one model for a real, minimal answer and returns
  `{ ok, model, ms, error? }`, with the provider's own short reason when it fails.
  `{ provider, model }` tests a linked provider with the credential the server already has;
  `{ baseURL, apiKey, model, api? }` tests a custom address before saving it. Nothing is stored.
- **Decision model**: `decisionModel` in `kou.config.json` is the one global `{ provider, model }`
  pair used only by codemode `classify`; both fields empty disables it, and it never appears as a
  chat model or profile. `GET /decision-model` returns it and `POST /decision-model` validates a
  strict `{ provider, model }` object (no unknown fields; strings trimmed; both set or both empty),
  persists it atomically preserving every other key and applies it live without restarting;
  invalid input returns 400. `GET /models` extends each provider entry with optional
  `decisionModels`: Zen publishes them as rows with `type: "decision"` (served chat `models` stay
  chat-only), and a `providers.json` entry may declare `decisionModels` for endpoints without
  `/models`. A decision request POSTs `{ model, state, questions }` as JSON to the provider's
  `systemone` endpoint derived from its base URL (Zen replaces its `/openai/` segment with
  `/systemone/` and appends `/systemone`; every other base appends `/systemone`), sends
  `Authorization: Bearer` only when a credential is present, times out after 30 s, and returns
  validated `{ model, answers }` or the provider's short error text (`src/llm/decision-model.ts`).
- **Official clients**: Claude Code (`claude/<model>`), Codex (`chatgpt/<model>`), Antigravity
  (`antigravity/<model>`) and Grok Build (`grok/<model>`), installed on the server's computer and signed in there by the person, can answer as one more model (`src/llm/native/`). Kou runs the
  unmodified program with its own prompt and tools, never opens its credential files, and uses the one account
  signed in there. The client asks for a tool and waits; Kou runs it with its usual rules and approvals,
  answers, and closes the client when the turn ends, is cut, or Kou stops. History and compaction stay in Kou.
  Codex and Antigravity only reuse their prompt cache inside a conversation that stays open, so after a chat turn Kou keeps
  theirs (`src/llm/native/parked.ts`: the two latest, for 30 minutes) and the next message sends only what is new. A summary of the
  conversation is asked in that same one, also in the middle of a task, and any tool call in it is refused. A new message that cuts the answer stops the model without closing the conversation,
  and what was running then counts as interrupted. When the
  prompt, tools, model, reasoning or earlier history differ, Kou closes it and starts another with the whole history.
  `GET /clients` reports each client (`installed`, `signedIn`, `version`, `enabled`) and
  `PUT /clients/:id` changes `enabled`; turning one on fails with `not_installed`,
  `signed_out` or `name_taken`. All are off by default, and a provider of the installation with the same name
  wins. While a client is off, the profile's
  backup model answers. `GET /clients/limits` asks each client in use, without calling a model, how much of the plan is spent: its
  `windows` carry `usedPercent`, the length in `minutes` and `resetsAt`, and are absent when the client could not say. Antigravity runs through its ACP interface with a private configuration folder that is
  deleted when it closes and asks for one tool at a time. Kou writes the earlier turns in the conversation
  Antigravity has just opened there and opens it again, so it goes on from its own turns; if it does not tell
  back exactly the same ones, it receives them as text (`src/llm/native/antigravity-history.ts`). Kou
  refuses any tool of its own and does not start a version that cannot be limited to Kou's tools. Grok Build also runs through ACP, with a
  private configuration kept while Kou runs; `GROK_AUTH_PATH` tells it where the person's sign-in is, and an API
  key is never used instead. Kou writes the whole conversation, with the new message, as a session of its own
  that the client opens, because in a request it would obey a word after `/` and read a path after `@`.
  That session keeps its id while the conversation, model and prompt are the same, since xAI recommends a
  stable one for its cache. Its
  model reaches Kou's tools through the client's `use_tool`, so their schemas go in the system text
  (`src/llm/native/grok-home.ts`). `DELETE /providers` turns a client off.
- **Synced provider accounts**: `GET /connectors` declares the local credential paths and, with
  detection, reports sources without secrets; `POST /connectors/import` links a source, then checks it by
  asking only for its model list (no model is called, and a failed check is reported in `test` without
  undoing the link). It stores the
  non-secret `{connector, source}` reference keyed by provider in `DATA_DIR/connector-sources.json`
  (written atomically) and writes only the non-secret provider entry to `providers.json`, returning
  metadata with `apiKey: ""` and no `env` field. A failing or read-only `providers.json` does not
  block the source reference from persisting. At boot, references from `KOU_CONNECTOR_SOURCES`,
  `KOU_CONNECTOR_SOURCE`, legacy `providers.json` entries and the data-directory store are merged
  and registered, so an import from any paired device survives a restart even when the working
  directory is not persistent: an account linked there whose `providers.json` entry is missing gets it
  written again. The credential is resolved from its original source on each request
  and no copy is stored in kou's files, settings, vault or chat. On boot, stale `providers.json`
  entries and `DATA_DIR/connector-sources.json` references that came from connectors no longer
  shipped are pruned automatically (each rewritten file keeps a `.bak` copy) and ignored, along
  with stale environment references to unknown connectors.
- **OpenCode Go and Zen**: one OpenCode account serves two providers. `opencode` is the Go subscription;
  `opencode-zen` charges the account credit per request. Linking the account adds both, each with its own
  source, address and model list, and removing `opencode` removes both. Detection and use follow the
  account OpenCode currently has active in its local store (`opencode.db`, table `credential`,
  `active = 1`, preferring the integration that serves each provider), re-read on every request so
  switching accounts in OpenCode applies on the next call and existing links follow the active
  account; without an active row there it falls back to legacy `auth.json` entries. An installation linked before Zen
  existed gets it at startup (`src/app/models/accounts.ts`); a removed Zen is kept as `dismissed` in
  `connector-sources.json` until the account is linked again. Zen is only listed: linking changes no model
  profile, and the desktop never preselects it. Its list keeps only
  chat models, by the `type` the service publishes, and marks with `free` in `GET /models` those published
  at zero price. Chat completions carry tools and a stable session id (`ses_<timestamp><random>`):
  the timestamp comes from the current clock and the random tail from the logical context and
  credential, so each chat, routine and worker keeps one id within a process. Go sends the CLI
  identity (`x-opencode-client: cli`, `user-agent: opencode/latest/2.0.28/cli`,
  `accept: text/event-stream`, `x-opencode-project: global` and `x-opencode-session` plus
  `x-opencode-session-id`) with an uncompressed JSON body. Zen sends the desktop-compatible shape
  (`x-opencode-client: desktop`, `user-agent: opencode/latest/2.6.6/desktop`, `accept: */*` and only
  `x-opencode-session`) with a gzip-compressed JSON body (`content-encoding: gzip`) and a fixed TLS
  cipher order pinned for the process as part of the same client shape. Catalog requests
  identify as `kou/<version>`. Zen chat completions also carry an `<env>` block with a neutral
  `Working directory: /workspace` line in the effective system content, appended once without
  replacing caller content or duplicating an existing block. A provider limit, including a refused
  free model (`FreeUsageLimitError`),
  is classified as `rate_limit` and shown as the provider's own short text, so it can be retried
  (`src/gateway/turn-error.ts`). Both clients
  show the two as one OpenCode, Go first, with the service, and whether it is free, beside each model
  and in the search.
- **Credential safety**: requests carrying a synchronized or live-resolved credential never follow
  HTTP redirects, including catalog, capability, probe and connector-test requests. Header
  templates (`$NAME`) expand from the ambient environment under the credential's own values, so
  registered fixed keys keep `$VAR` headers.
- **Removing a provider**: `DELETE /providers` (`{name}` or `?name=`) deletes only kou's entry from
  `providers.json`, removes its reference from `DATA_DIR/connector-sources.json` and forgets its
  credential key, synchronized source in memory and added models; the files of
  the owner client are never touched, so it can be synced again later. An unlinked account is kept as
  `dismissed`, so a client that still declares it does not bring it back at startup; linking it again
  clears the mark. A provider with a typed key is removed on its own computer. No other provider is picked
  automatically: a model profile that still names the removed provider fails its configuration
  check until another provider or profile is chosen, and capabilities are refreshed.
  `GET /connectors?detect=1`, import and removal drop the model catalog cache.
- **Precedence and credentials**: environment overrides apply to the remaining config keys
  (`DATA_DIR`, `MEMORY_DIR`, embeddings/reranker). Model profiles name their provider and model:
  `provider` is an entry in `providers.json` or the built-in catalog, a provider with its own key, or a manual endpoint whose
  address and key come from `PROVIDER`/`BASE_URL`/`API_KEY`; a catalog entry reads its own
  `apiKeyEnv` variable. An endpoint named by `PROVIDER` answers only for that name, `openai-compatible` or
  none answers for any name without an entry, and `API_KEY` alone belongs to `openai`; the key is never sent
  to another provider's address. Those variables no longer choose a global provider or model, and `MODEL`,
  `FALLBACK_MODEL` and `PROFILE` are gone. A missing model, provider or endpoint leaves
  configuration and history available; chat turns fail with the profile's configuration error and
  model-dependent routines record a `skipReason` (a skipped run) before running any script.
- **Retry chain**: the same model is retried up to two times with fixed short waits (500 ms
  and 1 s; `KOU_RETRY_BACKOFF_MS` sets the base), or only once when the call was cut for silence,
  because each cut already waited minutes; then the profile's fallback target answers
  under the same policy. `Retry-After` headers are ignored so a provider wait cannot stall the
  turn. Each new turn or top-level call starts with the primary model again. The fallback may use
  another provider and model, and applies its own reasoning and context window (the history is
  trimmed to its window). Every retry carries the same context so the model continues instead of
  repeating work. While waiting or trying a retry, the turn reports `phase: "retrying"` with
  `detail: "primary"` or `"fallback"`. An aborted turn is never retried, and a content filter moves
  straight to the backup. The chain covers the main stream, the three rescue calls, compaction
  summaries, routines, reviews and subagent forks; the SDK's own retries are disabled
  (`maxRetries: 0`) so two retries mean exactly two. On the desktop, the host forwards the
  connector sources of the active and saved providers, so a fallback to another synced provider
  receives its own credential.
- **Model profiles**: `modelProfiles` in `kou.config.json` is an object keyed by a stable profile
  id. Each profile is `{ name, primary: { provider, model, reasoning, contextWindow }, fallback:
  target | null }`: `provider` names the provider entry (catalog or manual endpoint) and `model`
  its model id; `reasoning` applies per target (`provider-default` by default; also `minimal`,
  `low`, `medium`, `high`, `xhigh`, `max`, `none`), and `GET /models` lists in `reasoningLevels` the
  ones the provider publishes for each model, from less to more, or omits it when the provider does
  not say; `contextWindow` is an optional positive integer
  from older versions, used only when the provider does not publish one for the model. `fallback` may name a different provider and
  model; `null` means none, and a fallback equal to the primary in provider+model is ignored. The
  `default` profile (id `default`) always exists, its name is editable and it cannot be deleted;
  new sessions and sessions without another profile use it. Other profiles receive generated ids
  (`p_xxxxxxxx`), can be created and deleted, and names are unique case-insensitively (up to 64
  characters). Sessions, subagents and routines store the canonical id.
  `GET /model-profiles` returns `{ profiles: ModelProfile[] }` with the default first and the rest
  sorted by name; `POST /model-profiles` with `{ profiles: [...] }` replaces the full list (new
  profiles omit `id`; the `default` must remain; invalid names, providers, models, duplicate names
  or ids return `400` with the reason, and removing a profile referenced by a session or routine
  is rejected). The route persists `modelProfiles` atomically into `kou.config.json` preserving
  every other key and applies the change live without restarting, refreshing capabilities.
  A single resolver picks the profile with precedence explicit profile > chat session's
  `model_profile` > `default`. A session's profile governs its turns, compaction, self-review and
  the subagents it delegates unless they choose another; `delegate_task` takes `profile` on
  `start`/`send` by name or id (omitted on `start` inherits the delegating run's profile, `""`
  selects the default; stored in `agent_sessions.profile`), and the goal reviewer uses the same
  profile. A routine stores `profile` (id) when created or edited and otherwise inherits the bound
  session's profile. `GET /routines` includes `modelProfile` (`""` when inherited) only for
  routines that run a model of their own, and `POST /routines/profile` with `{ id, profile }`
  changes it by profile id or name (`""` inherits again) and returns the updated list; an unknown
  profile returns `400 unknown_model_profile` and any other routine `404 routine_not_found`.
  Dreaming uses the default profile; `journal-close` does not call a model. The agent only sees profile names (tools read the
  live list), never model ids. An unknown profile fails before any provider call listing the
  available names.
- **Model media capabilities**: `vision`, `audio`, `video` and `documents` (PDF) follow the model
  of the active run's model profile and come from the provider's model metadata
  (`architecture.input_modalities` or `modalities.input`). Each modality is `true`, `false` or
  unknown: a listed model without metadata, an unreachable catalog or a failed probe leaves it
  unknown, and an invalid or empty provider/model has no capabilities. A model accepts documents
  when its metadata declares `file`, `document` or `application/pdf`. Capabilities are persisted per
  `provider/model` in `kou.db` (`model_capabilities`, with `source` `catalog` or `learned`):
  a target without a stored row is queried from `/models` with up to three short attempts on first
  appearance, profile save or provider change, and edits apply live without a restart. Boot loads
  the stored table before turns and only queries still-unknown targets, so a known model never asks
  the catalog again; removing a provider drops its rows and refreshing provider credentials clears
  them first. The context window the provider publishes is stored in the same row and follows the same
  rule, so rows saved by older versions ask once. A known `true` attaches the media directly, a known
  `false` becomes a per-file note without sending the file, and an unknown modality is tried
  optimistically. A call the provider
  answers stores `true` (`learned`); an explicit unsupported-modality error stores `false`
  (`learned`, correcting a stored `true`), and the turn replaces the rejected attachment with a
  text note and retries the same call so the model receives the notice. Invalid media data,
  timeouts, rate limits and server errors keep the modality unknown. `read` returns images, audio,
  video and PDF documents as file parts for the model and rejects a modality or format the active
  model does not accept with an explicit error (`image input is not supported by the active
  model`, audio outside wav or mp3, documents other than PDF, or an invalid image); an animated or
  otherwise unsupported image variant returns a note instead of media. There is no separate
  vision model or image-analysis tool. Incoming user attachments and supported media travel as
  file parts; an unsupported modality or format, missing, unreadable or oversized file, or path
  outside the readable roots becomes an explicit per-file text note without failing the turn.

## Tools and permissions

A cut command takes its whole tree down: `runExecFile` (`src/tools/context/context.ts`) spawns detached on
POSIX and runs its own deadline timer, so `killTree` fires while the shell is still alive to be
walked (`taskkill /t /f` on Windows, `SIGKILL` to the process group elsewhere). A turn's abort
kills the tree the same way before execFile's own signal handling would only kill the shell. A
codemode run that times out or fails aborts the calls it left in flight; waiting for an approval does not spend its limit. `bash` returns `exit_code`,
and on Windows PowerShell output is switched to UTF-8.

Tools are registered in `src/tools/` (filesystem, `bash` with background sessions, `computer`,
browser, session and memory search, skills, routines, todo, records, voice, `gmail` and `calendar`
for the connected Google account, `codemode` for external MCP tools, `vault`, `delegate_task`).
Record identities are globally unique and immutable; a stored todo reference is resolved by its identifier when read after a record moves sets, while new todo links and direct record reads still require the current `set/identifier`.
Every call goes through `gated()`:

- **Permissive by default.** Every tool and action runs without asking; there are no permission
  profiles or built-in command blocklists. `permissions.tools.<tool>` accepts a legacy string
  (`"ask"` or `"deny"` for the whole tool) or an object keyed by action with an optional `"*"`
  default: `{ "<action>": "auto" | "ask" | "deny", "*": "auto" | "ask" | "deny" }`. Legacy
  `permissions.tools.view` rules are migrated to `widget` on config load (with a `.bak` copy and
  `widget` taking precedence per action); the retired `view` tool name is no longer honored. The action
  comes from `args.action` when the tool has one (`memory`, `manual`, `routine`, `todo`,
  `sessions`, `record`, `browser`, `codemode`, `widget`, `vault`, `process_manage`,
  `delegate_task`, `skill`, `gmail`, `calendar`); one-operation tools resolve from the string, `"*"` or their single
  rule key. Rules saved as `memory_<action>` or `manual_<action>` still apply, and the stricter one
  wins. Precedence per call is specific action > `"*"` > legacy string > `auto`; `"auto"`
  is equivalent to absence except as an explicit override of a non-auto `"*"`. `"deny"` always
  blocks. Shell tools check `exec.deny` patterns first, then the tool/action rule, then
  `exec.ask` patterns (glob patterns matched case-insensitively against the full shell command,
  with `.` matching newlines so chained commands are covered). MCP calls keep the existing order:
  tool/global deny, invalid or denied server access, read-only enforcement, global rule ask,
  server `ask`, per-tool MCP rule ask. `vault.fill` always asks unless denied or used without asking. Object rules merge
  per action. Shell tools have no code blocklist:
  deletions and other destructive operations follow the tool description and system guidance
  (verify exactly what will be removed, never delete unsolicited files, ask the person for
  textual confirmation when a deletion is destructive or ambiguous). The container remains the
  execution boundary.
- **Live permissions.** `GET /permissions` returns the effective snapshot used by the desktop
  Settings tab: `{ tools: [{ name, actions, default, rules }], exec: { ask, deny } }` (tools
  sorted alphabetically; `actions` is `[]` for one-operation tools; `default` and `rules` use
  `auto`/`ask`/`deny`). `POST /permissions` receives a patch
  `{ tools?: Record<string, "ask" | "deny" | Record<string, "auto" | "ask" | "deny"> | null>, exec?: { ask?: string[]; deny?: string[] } }`:
  each `tools` entry replaces that tool's rule (`null` or `{}` removes it), and an included
  `exec.ask`/`exec.deny` replaces its list after trimming and dropping blanks; invalid types
  return 400 with the reason. The route persists `permissions` atomically into
  `kou.config.json` (preserving other keys and `$comment`), re-parses the rules and calls
  `Policy.updateRules` on the shared instance so the next tool call uses them without a restart.
  The action catalog per tool lives in `src/tools/actions.ts`; MCP servers and their tools are
  listed in the same Settings tab through the existing MCP inventory and access API, and a
  configured global `mcp` rule appears as one more tool.
- **Vault approval.** Filling a saved credential asks, for both login and card, even with
  no configured rules, unless the person allowed that credential to be used without asking, which also goes before an `ask` rule; approving takes the PIN every time (denying does not) and a card fill also requires the enrolled-device
  signature. Listing credentials never asks and also works while the vault is locked.
  `permissions.tools.vault` may ask or deny all vault actions. Any routine (including a system
  routine, which falls back to the default chat session when unbound) or worker subagent routes
  the approval to its bound/default or parent chat session, like the browser `handoff` card; a
  context with no person (the goal reviewer) gets an unavailable denial.
- **Approval flow.** Approvals are once or no; the always option is gone. Routine and worker
  subagent approvals — browser `handoff`, vault fill and any `ask` rule — reach the person as the
  same in-chat card/approval in the owning chat session: the routine's bound session (or the
  default chat session for a system routine without a binding) or the worker's parent chat
  session. Regular top-level turns keep their session. A context with no
  person or approver available (the goal reviewer) fails with a clear unavailable reason; a
  timeout leaves the action pending (five minutes by default, `KOU_APPROVAL_TIMEOUT_MS`). After
  approval the context and rules are rechecked before running.
- **Filesystem.** `read`, `search_files`, `bash.cwd` and browser uploads resolve the real path and
  honor the context's `readableRoots` when set; `write` and `edit` honor `writableRoots`. With no
  override the file tools reach the machine, the same scope as the shell, and can touch anywhere
  the OS user can; OS permissions still apply. There are no filename/path refusals for secrets or
  system paths, and no system-directory or filesystem-root blocks. Read and write overrides are
  independent, and functional context scopes still exist: the review context sets its own
  readable, writable and protected roots (`readableRoots` = skills directories, `writableRoots` =
  the first skills directory with `kou-ops` protected), and the memory, manual and identity note tools
  work on their own notes. Those are scope rules for those contexts and tools, not filesystem sandboxes for regular
  turns. New targets resolve through their nearest existing ancestor. Paths may be absolute
  anywhere or relative to the data directory; file tools and browser uploads use the same
  resolution and readable-root validation. For text files, `read` accepts optional `offset`
  (1-based starting line, default 1) and `limit` (maximum lines, default all remaining); with
  either supplied, `content` is just that slice and the result carries
  `range: { offset, lines, totalLines }` (`lines` is the number returned; past EOF content is
  empty with `lines: 0`), so large files can be read in slices. Replacing or editing a file keeps
  its line endings, UTF-8 BOM and POSIX mode; a file that is not valid UTF-8 is refused untouched.
  Without them, text files return whole with head-and-tail truncation when huge; media ignores
  `offset` and `limit`. Vault files are encrypted with the user PIN and are not path-blocked:
  reading or writing a vault path does not reveal credentials; the `vault` tool approval, PIN and
  device signature and browser credential protection remain. The daemon's
  `kou.config.json` in the working directory can be edited the same way; hand-edited
  configuration changes are read at startup (after a restart from the desktop host or service
  supervisor), while permission and model profile edits saved from the app's Settings apply
  immediately live.
- **Processes.** Process list, poll, log and wait are read-only actions; input, EOF and kill
  mutate.
- **Audit.** Every decision is appended to the JSONL audit: tool, command, real cwd, mode
  (`auto`, `ask`, `blocked`), reason and decision. Audit failure before execution blocks the
  call. It omits search query text and raw process input; commands recognized as referencing
  secrets are masked.

## Timeouts

Per-operation limits, all env-overridable: tool 180 s (`KOU_TOOL_TIMEOUT_MS`), step 30 min
(`KOU_STEP_TIMEOUT_MS`), no tokens for 60 s (`KOU_CHUNK_TIMEOUT_MS`) and first token 3 min
(`KOU_FIRST_CHUNK_TIMEOUT_MS`): a loaded provider is slow to start and then streams steadily. Any streamed content token, including reasoning and tool-argument
deltas, resets the silence watchdog; tool execution is harness work, not silence. The same
watchdogs cover the turn, continuations, rescue calls, forks, compaction summaries, reviews and
classifiers. As a last
resort, a turn with no activity (streamed output included) for 10 minutes (`KOU_TURN_INACTIVITY_MS`, 0 disables) is aborted by
`gateway/turn-liveness.ts`, freeing the single-turn slot; the channel gets an inactivity notice
naming the deadline. App clarification cards have no time limit. Tool approvals retain their own configurable deadline:
that wait does not count against the tool limit, and a call cut while it waited never runs, even if
it is approved later.

## Extension points

- **External tools (MCP) through `codemode`** — a real client (`@modelcontextprotocol/sdk`)
  connects over stdio (`command`+`args`) or streamable HTTP (`url`+`headers`), configured through
  `MCP_SERVERS` (JSON), `mcp`/`mcpServers`, or `<dataDir>/mcp.json`. Native `mcp_*` tools do not
  exist: external tools are reached only through the single `codemode` meta-tool, whose actions are
  `list` (servers and tools with server/query filters and pagination), `describe` (input and output
  schemas for chosen tools or a whole server) and `run` (JavaScript in a QuickJS WASM sandbox).
  Server and tool names are normalized to `snake_case` identifiers with numeric suffixes on
  collision; the original names are kept for the real MCP call. Prompt/resource tools are
  filtered. `run` executes the body of an async function in a fresh worker thread per call:
  external tools are called as `await tools.<server>.<tool>(args)`, core tools from the allowlist
  (`read`, `write`, `edit`, `bash`, `browser`, `search_files`, `search_history`, `memory`, `manual`, `todo`,
  `sessions`, `record`, `transcribe`, `process_manage`, `skill`, `classify`) as
  `await tools.<name>(args)`. `classify` takes `{ state, questions }`, has no model parameter and
  calls the configured global decision model, returning `{ model, answers }` or a readable error
  when it is unset or the provider fails. It is policy-gated under `classify`, never registered as
  a native tool, and only exposed inside codemode `run`: the main agent, subagents,
  routines and notification collectors with `runtime: "codemode"` reach it only through codemode, and the goal reviewer does not receive it. `search_history` reads the current
  chat session by default; `session` takes the id of another one, or `all`, and covers only the sessions in the person's list, never deleted chats or internal transcripts. `browser` is available for every action except `handoff`, which is
  rejected inside the sandbox; user-facing, computer, vault, routine, delegation and codemode itself
  stay outside `run`. Every inner call still passes the policy gate, argument
  validation and audit under its real tool name (`mcp` for external calls). The limit is a fixed 60 s (not
  configurable), with a 64 MiB heap, 1 MiB stack, 1 MiB per-result cap, at most 8 concurrent host
  calls, and bounded output/logs (128 KiB/32 KiB; a larger final result spills to
  `<dataDir>/scratch/codemode/`). Codemode is one of the untrusted tools (`browser`, `gmail`,
  `calendar`, `codemode`, and MCP calls under `mcp`): `gated()` wraps every non-metadata string in
  their results in `<untrusted tool="…">`, recursively and preserving object and array shape,
  while metadata keys (`id`, `url`, `path`, `ok`, `action`, `status`, `mode`, `op`, `tab`, `ref`,
  `role`, `tag`, `selector`, `kind`, `type`, `mime`, `spillPath`, `blocked`) and non-strings stay
  unchanged. Inner codemode calls run with raw results and only the final output and logs are
  marked once. Core tools (`read`, `search_files`, `bash`, `process_manage`, `computer`,
  `search_history`, `transcribe`, `web_fetch`, `web_search`) stay trusted. Scope filters the
  catalog: routines and subagents keep `codemode` with only the tools
  they can reach, and the reviewer gets a read-only subset. MCP tool
  calls gate under `mcp`, so `permissions.tools.mcp: deny` blocks every external call and
  `mcp: ask` (or an action rule resolved for the call) asks on every call;
  `permissions.tools.codemode` governs the tool itself. The Settings Permissions section lists each
  MCP server's tools and edits their allow/ask/block exceptions through the MCP access API. A failed
  server is isolated and retried once, and keeps answering with a readable error until it returns.
  Every handshake request carries `CONNECT_TIMEOUT_MS` (10 s) instead of the SDK's 60 s default,
  so a server that never answers costs 20 s of boot (two attempts), not two minutes. A call whose
  connection drops is retried only when the tool declares `readOnlyHint: true` or the HTTP server
  answered 404 to a session it no longer knows (the call never ran); anything else may
  have run, so the error says so instead of repeating it.
- **Inventory compatibility** — `GET /inventory` still carries an empty `plugins` array alongside
  the MCP inventory because Android clients reject a response without it; the product itself no
  longer has plugins.

## Google integrations

`src/integrations/google.ts` owns the read-only Google connection for Gmail and Calendar.
Configuration comes from the environment: `GOOGLE_CLIENT_ID`, optional `GOOGLE_CLIENT_SECRET`
and optional `GOOGLE_REDIRECT_URI` (default
`http://127.0.0.1:8788/integrations/google/callback`). Without `GOOGLE_CLIENT_ID` the service
reports itself unavailable, the auth route answers with a clear error and the agent tools are not
registered. The desktop app does not offer this connection.

The server generates the authorization URL with PKCE (`S256`), a single-use random `state` kept
in memory for ten minutes, and the scopes `openid`, `email`,
`https://www.googleapis.com/auth/gmail.readonly` and
`https://www.googleapis.com/auth/calendar.events.readonly` (`access_type=offline`,
`prompt=consent`). A client opens that URL in the system browser. Google returns to the
public callback `GET /integrations/google/callback?code&state&error`, which validates and
consumes the state, exchanges the code at the token endpoint with the saved verifier, reads the
email from the Gmail profile when possible, writes `<dataDir>/integrations/google.json`
atomically with mode `0600` and answers with a simple HTML page containing no secrets. Expired
access tokens are refreshed with the refresh token 60 seconds before expiry and persisted again.

Routes on the push channel: `GET /integrations/google` returns
`{available, connected, email, scopes, redirectUri}`, `POST /integrations/google/auth` returns
`{url}`, and `POST /integrations/google/disconnect` deletes the stored token; all three require
the device bearer like the other authenticated routes. The callback is public because the
browser arrives without a device token. Tokens, the refresh token and the client secret never
reach the renderer, the model or the logs.

The agent tools live in `src/integrations/tools.ts` and are registered in `createBaseTools`
when the Google service is configured: `gmail` with actions `search` and `read` (snippet and headers
for search, plain-text body capped at 8000 characters for read) and `calendar` with action
`events` (default now to seven days ahead, bare dates are local midnight, `calendarId` default
`primary`, `maxResults` 1..50, `truncated: true` when the range holds more).
Both are read-only, pass through `gated()` and the permission/audit rules under their tool
names, and return readable errors pointing to Integrations when the account is disconnected.
The remote callback for Docker/Linux servers remains pending; the base works on the local
managed instance.

## Search

`search_files` goes through `runSearch` (`src/tools/search/search-engine.ts`). ripgrep — bundled as
`@vscode/ripgrep` and resolved lazily per platform — walks the tree with the product's own pruned
dirs and size cap and reads no `.gitignore`, exactly like the fallback. A pattern ripgrep cannot
compile (JavaScript lookarounds) or a platform without the binary falls back to the in-process
walk, which runs inside a worker thread (`search-worker.ts`). Both paths carry a deadline: 60 s
by default, `timeoutMs` per call, `KOU_SEARCH_TIMEOUT_MS` as the seam. A cut search returns what
it reached with `timed_out: true`, so a runaway regex costs the worker, never the agent.

## Edit tool

`applyFuzzyEdit` (`src/tools/fuzzy-edit.ts`) tries nine strategies in order, strict to loose:
`exact`, `line_trimmed`, `whitespace_normalized`, `indentation_flexible`, `escape_normalized`,
`trimmed_boundary`, `unicode_normalized`, `block_anchor`, `context_aware`. It stops at the first
strategy with exactly one match; more than one region is an error. If every strategy misses but the
replacement is already in the file (and the old text is not), the edit is reported as an
already-applied no-op and the file is not rewritten.

## Desktop app (Electron)

`desktop/` is the Windows client: Electron main + sandboxed preload + React renderer (Vite,
`electron-vite`). The renderer never runs Node; it reaches the harness over HTTP/WS and the main
process through the typed `window.kou` bridge (`contextIsolation`, `sandbox`,
`nodeIntegration: false`, CSP injected at build time, external links only through
`shell.openExternal`).

- **Contract**: `packages/protocol` (`@kou/protocol`) holds the Zod schemas and types shared by
  the harness and the desktop client. The desktop imports only from that package, never from
  `src/`. Request schemas are strict: a route answers 400 to a body with an unknown field.
- **Sidecar host**: the main process (`HostController`) can own a local harness: it spawns
  `KouServer.exe`/`node` from `resources/server` (packaged) or the repo harness in development,
  polls `http://127.0.0.1:8788/health` (15 s timeout, so brief local-model work does not
  look like a dead server), reads the pair code from stdout and the
  `push_codes` table of `data/kou.db`, supervises it with backoff and stops it on quit.
- **Entry and runtime**: `src/main/index.ts` is a small stable entry with what Electron allows once
  per process (app identity, single-instance lock, scheme registration, quit handling). It imports
  `runtime.js`, a separate self-contained bundle with everything else. After the updater swaps the
  folders, the entry releases the running runtime (IPC handlers, tray, shortcuts, auxiliary
  windows, timers, server host), imports the new file under a fresh URL and hands it the same main
  window. If it cannot be imported or started, the previous runtime, still in memory, starts again
  together with the folder rollback. `runtime-contract.ts` is the interface between both.
- **Pairing and secrets**: pairing goes through `POST /pair` with an Ed25519 device key whose
  private half stays in the main process (`device-key.json`); instance tokens and provider
  configuration are encrypted with `safeStorage` (`secrets.json`, `host-config.json`). The
  renderer receives tokens in memory over IPC.
- **Screens**: onboarding (provider, model, a real test of that model and a conversation, typed or
  spoken, that proposes the first sessions; it follows `GET /setup`, so it goes on where it was left,
  and without a working model, or on a server without that route, it names a single session instead),
  where Kou says its lines aloud once its local voice is ready unless muted, and a dialog to link
  another Kou (address + code + names), chat
(timeline with virtualized rendering, markdown with section hierarchy, tasks, proportional tables, callouts, copyable code blocks and remote images that load only when tapped, attachments — including PDFs, received or pending, as file rows
with name and size that open, page by page, in a full-screen viewer
to zoom, pan and move between pages, audio and video players — voice
notes, tasks, approvals, questions, search, selection), session list (create, rename, delete with confirmation, recently deleted sessions to restore or purge), calls
  (live WebSocket `/call/live`; a finished one replays its recording along the transcript), routines,
  integrations, session profile (name, emblem, model profile, and the photos, files, audio and links
  of the conversation read from `/history`), instance profile and settings
  (editable instance name, also reachable from the sidebar instance menu; appearance/language,
  a unified Models section with providers, a live model-profiles editor — name, primary
  provider/model/reasoning/optional context window and optional fallback — a global
  decision-model picker (one provider/model picked from the catalog's decision models or typed
  manually, separate from chat models, used only by codemode `classify`), with no
  global model/provider/reasoning/window fields, plus the chat's per-session model-profile
  selector; a Permissions section with per-tool and per-action Allow/Ask/Block controls, shell
  pattern editors and MCP tool permissions, voice, memory, vault, remote tunnel + QR, local server
  controls, notifications, version), with settings organized as a list of sections beside the one
  that is open; what few people change sits under Advanced; settings search switches to the section containing the match and focuses the control, and
  unsaved drafts persist across sections. The Permissions and Models edits go through
  `GET/POST /permissions`, `GET/POST /model-profiles` and `GET/POST /decision-model`, and the
  session selector through `POST /sessions/profile`; all apply without restarting. Rows disable while saving and errors
  revert the optimistic state with a toast.
  Routines and tasks remain accessible while disconnected and show the profile connection state.
  Widget cards (wire kind `view`) register their built document through the main-process widget
  protocol and load it in a sandboxed iframe; the parent card talks to it only through validated
  messages (size, prompt, http(s) link, error, theme and lock state), and action controls stay
  disabled while a prompt is pending or after it is sent, re-enabling on failure. Legacy local-media
  tickets remain served for older clients but new widgets contain no `file://` references. Arriving
  widgets count as notifications like replies: they mark
  the session unread, play the notification chime and show a background banner. With
  notifications enabled, replies and widgets play the notification chime and action requests play
  a distinct sound and show their system notification, even in the active chat, without an
  in-app alert toast. System banners for regular messages only appear in the background.
- **Chat chrome**: while a turn runs, the chat header shows only a generic
  `Working…`/`Trabajando…` status (tool detail stays in the timeline), each sidebar session row
  carries an accessible working indicator beside its unread badge, a question series is answered
  one step at a time with a review before sending (dictation fills the current step through
  `POST /dictation/transcribe`), and the video player's
  playback-speed selector is a custom glass listbox with keyboard navigation.
- **Navigation**: the chat header opens the session profile and the instance menu opens the
  instance profile. Routines, tasks, integrations and profiles have no back button: the sidebar
  stays available, behind its toggle in narrow windows.
- **Sidebar**: instances are headings with their connection state and their sessions indented
  below. They reorder by drag or `Alt`+`↑`/`↓`; the order lives in `instances.json`.
  Each heading folds only its own sessions and does not change the open conversation; an instance
  without sessions, or any instance in the compact rail, is selected by its heading.
- **Gateway additions**: `GET /tunnel` reports tunnel availability/state/URL/code and renews the
  pairing code on its own when it expires; `POST /tunnel {enabled}` starts or stops OpenTunnel
  at runtime (409 when a fixed `publicUrl` is configured) and `POST /tunnel/code` issues a fresh
  pairing code on demand. Session endpoints are listed under Channels.
- **Windows shell**: tray menu, numeric taskbar badge for unread notifications and pending actions,
  close-to-tray, autostart (`--tray`) for installed builds, single-instance lock, native
  notifications, `powerSaveBlocker` during calls and recordings.
- **Packaging**: `scripts/package-desktop.mjs` builds `Kou-Setup-<version>.exe`, a per-user
  one-click NSIS installer (electron-builder, default folder
  `%LOCALAPPDATA%\Programs\kou-desktop`) with the Electron runtime, `resources/app` and
  `resources/server` (compiled harness + `node.exe` renamed to `KouServer.exe`). It extracts
  the embedded 7z payload with the bundled multi-threaded `7za.exe` (a few seconds) instead of
  electron-builder's single-threaded `Nsis7z` plugin; `scripts/package-desktop.mjs` patches the
  NSIS extractor macro at package time and verifies the template shape so an electron-builder
  update fails loudly instead of silently reverting to the slow path. The same script compiles
  `desktop/scripts/installer-splash.cs` with the stock .NET Framework `csc.exe`, embeds the
  splash in the NSIS installer and patches electron-builder's NSIS install section template
  (with shape checks) to hide the stock window and launch that splash for interactive runs. The
  splash is the only visible installer UI: a dark card with the Perseus mark, version and
  animated orange progress bar; it closes when the installer process exits after opening Kou.
  Before extracting, the patched installer stops a running Kou/KouServer via `taskkill` instead
  of the stock NSIS dialog. Silent `/S` runs skip the splash and rely on electron-builder's
  silent process check, so unattended installs and the packaged E2E behave the same. The
  installer creates desktop and Start menu shortcuts, and the app seeds
  `%LOCALAPPDATA%\kou\server\kou.config.json` when missing while keeping `data/` and config
  outside the install folder, so reinstalling or uninstalling preserves them. The script also
  builds `Kou-<version>-windows-x64-update.zip` (`app/` and `server/` only) for the in-app
  updater. The staged server keeps only Windows x64 binaries and drops browser-only and duplicate
  runtime files so the installer stays small; the local model packages move to a separate signed
  runtime archive downloaded on first use, and the staged server carries `runtime-packages.json`
  so the same packages can instead be installed from the npm registry with their lockfile
  integrity when the release feed is unreachable. `DesktopUpdater` reads `kou-update.json`, verifies the payload, swaps both folders
  with rollback once no turn is running, replaces the main code and reloads the window; `scripts/serve.mjs` supervises the server so
  Docker/Linux/app-folder updates restart the new code in place. See `desktop/README.md` for
  commands, tests and storage paths.
