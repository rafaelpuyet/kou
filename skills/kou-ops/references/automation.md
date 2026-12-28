# Automation — Proactive Routines

Use this reference for tool inputs, run state, and delivery details. For setup and troubleshooting, see
[[../cases/automation/operate]].

`<dataDir>` is the state root (`DATA_DIR`, default `./data`). There is one installation per data directory.

## The files

All paths are relative to `<dataDir>`. Routine definitions live in `cron/jobs.json`. Use `routine list`
to inspect the live definitions.

- **The `todo` tool** — the only list of pending work. Items are structured JSON with auto-ids. Actions: `add`,
  `list`, `get`, `update`, `delete`, `notify`.
- **Routine state** — managed via the `routine` tool (`log`, `get_state`, `clear_state`). Entries are stored
  per-job in `routine/state/<name>.json` and injected into the worker's prompt on each run.

## Todo item format

Manage items through `todo`; the installation stores them in `todo/items.json`.

Each item has:
- `id` — auto-generated (`t-1`, `t-2`, …)
- `title` — required, short, self-contained; the urgency lives here, not in a priority field
- `content` — durable Markdown: what has to arrive or change, the references, the next step, and the closing condition
- `context` — dated log, appended by `todo update` and `todo notify`; never overwritten
- `due` — optional date, preferably `YYYY-MM-DD` (also accepts `DD-MM-YYYY`); ordering comes from this and age, never from a priority
- `nextCheckAt` — optional ISO timestamp with a timezone for the next useful progress review of the item; not a deadline. When set it is preferred; otherwise a fallback window shortens as `due` nears and keeps a final predeadline opportunity twenty minutes before the deadline even when `nextCheckAt` falls later. Due items for one bound chat session are reviewed together in an isolated ephemeral batch, not an ordinary chat turn, independently of a busy chat; the bound session provides reference and receives delivery, approvals and calls, history is queried only when needed, and a review may end silently
- `sessionId` — bound chat session that owns the item for progress reviews and delivery; legacy items without one use the default session
- `record` — optional `"set/identifier"`; `todo get` returns that record complete and reading a record lists the todos that point at it. Empty string removes it
- `createdAt` / `updatedAt` — ISO timestamps; `updatedAt` is available as `expectedUpdatedAt` for conditional updates or deletes

`todo list` returns `{ total, items }` with each item's `id`, `title`, `content`, `due`, `nextCheckAt`, `sessionId`, `record`, `createdAt` and `updatedAt` (not `context`); read the detail with `todo get`. That keeps a
long list readable and makes the expensive read explicit.

Use one item per objective. Start authorized task work in the current turn when discovered or possible; recording it or scheduling a review does not postpone it. `due` is the deadline; scheduled delivery uses a routine, while progress reviews run isolated and ephemeral in batches per bound chat session, separate from routines and never as an ordinary chat turn. The bound chat session is for reference and receives delivery, approvals and calls; its history is consulted only when needed, and a review runs independently of a busy chat. `nextCheckAt` chooses the next useful progress review when present; the fallback shortens as the deadline nears and always keeps a final predeadline opportunity twenty minutes before the deadline, even if `nextCheckAt` is later. Reviews are not reminders, guarantee no exact delivery time, do not nag, grant no permission and preserve pauses, refusals and quiet. They are not stored routine jobs, add no tool and leave notification intake unchanged. `todo notify` is only a dated
line in `context`; it changes nothing else. Closing requires a `resolution`: `todo delete` removes the item and
always appends a durable close line to `todo/closures.jsonl` (`id`, `title`, `content`, `context`, `due`, `record`,
`resolution`, `actor`, `closedAt`). When a worker (`actor` other than `base`) creates, edits or closes an item, a
passive `user` message named `todo` (`[todo created|edited|closed] id · title · due · by: actor`) is appended to
the bound session, or the default session if the worker has none.

## Routine state

State between runs is managed by the `routine` tool, not by manual file reads/writes. On each run:
- The last N state entries (default 5, configurable with `stateMaxEntries`, max 20) are injected automatically.
- The worker logs a summary with `routine log` after doing its work.
- Use `routine clear_state` to reset when entries become stale.

For a digest candidate, use `routine log` under the job's exact name and start `summary` with `For digest: `.

## Todo handoff

Use `todo add` or `todo update` to describe the handoff in `content`; put the date and the evidence in
`context`. Set `nextCheckAt` for the next useful review in the bound chat session, keeping it distinct from the
`due` deadline. Each review is an isolated ephemeral batch, not an ordinary chat turn, and the bound session provides
reference and receives delivery, approvals and calls; history is queried only when needed. Choose the relevant items from `todo list` by their `title`, `due`, `nextCheckAt` and `record`,
then open the one you need with `todo get`. Verify permission against the original scope and current evidence.

Before acting on an open item, call `todo get` with its id and `reserve: true`, then read the returned version
and current source. A reservation coordinates workers within this process and grants no authority over the
underlying resource. If another run holds it, leave the action with that run and continue independent work.
Use plain `todo get` without reservation for read-only inspection. After an interruption, check what actually
happened before retrying any effect.

To protect a shared `todo update` or `todo delete` against a stale read, pass the `updatedAt` from `todo get`
as `expectedUpdatedAt`. If the item changed, re-read it before continuing. Close a resolved item with
`todo delete` after confirming the closing condition and writing the `resolution`. Return `[SILENT]` on its own
when no message is due.

## Delivery (kou specifics)

The scheduler delivers a scheduled worker's final text. A manual `routine run` returns the result to the
invoking agent. A one-shot with `message` sends the supplied text verbatim. Manual `routine run` previews
that text and leaves the delivery scheduled.

A model's silence marker is consumed by the scheduler. Use `[SILENT]` on its own. Empty model output is a
failure, which stays in the run record for investigation.

Inspect `cron/executions/<routine>.jsonl` for the last fifty runs. Group `ok: false` entries by day and compare
their `error` fields for repeat failures. A run failure is recorded without a routine message. The delivery
path can report a failure when a message was due. Compare the execution result with destination evidence
before retrying an uncertain side effect.

## Creating a routine

Use `routine create` or `routine edit` with the name and schedule. A `once` schedule is
`{ kind: "once", runAt: "<ISO>" }`. Repeated schedules can be
`interval` (milliseconds), `hourly`, `daily`, `weekly`, or a five-field `cron` expression. A standing
routine with a clear end should close itself after verifying that condition. A routine may also set
`profile` by model-profile name (or id); otherwise it inherits the bound session's active model
profile, and system routines use the default session's active profile.

Use `message` alone for a one-shot with its exact wording ready. Use `prompt` when the work needs judgment
and attach the relevant `skills` if the job is specialized. Each attached SKILL.md is loaded at the start.
Use `script` for a check code can do. A script can either supply context to a prompt or deliver its own
output with `noAgent: true`. Scripts run from the server process working directory until they
exit or the scheduler cancels them.

### Wake gate (cheap polling)

A `script` can suppress work and delivery by ending stdout with `{"wakeAgent": false}`. For a hybrid
routine, `{"wakeAgent": true}` can supply a `prompt` and `skills` for that run. Other output is context,
and empty stdout still wakes the model. A script that fails stops the run without
waking the routine's model: the error goes to the bound chat and opens one turn there to repair it, once until
the script works again or the routine changes. The system does not repeat a script, so retries for temporary
failures belong inside it. Use the explicit false gate when the routine's only purpose is reacting
to a qualifying change from that check. The gate covers the routine's own run only: a routine with
`notifications` has no clock run, and its collector wakes it when a group's window closes.

### Notification input

Attach `notifications` to a model-driven routine when a source should wake it on its own events. That routine
runs only on those events: it has no clock, so give it `schedule: {"kind":"events"}` and no pre-run gate.
`target` selects where a closed case goes: `isolated` (the default) opens one routine run for self-contained
work, and `session` queues one internal turn in the routine's bound chat session for an event that continues
that conversation or needs a decision made there. The collector supplies evidence directly to the selected
target, with no separate model classification; a session turn follows normal chat delivery and needs no
isolated run log. `scriptPath` points to the collector, `intervalMs` is how often it looks (at most half the cooldown),
`cooldownMs` keeps a group open until it has been quiet that long, `maxWaitMs` caps the wait, and `prompt`
is the recipe for reading the events, not classification criteria. Without a cooldown each event is its own
case. The script decides what to emit, including outgoing messages; kou does not interpret direction. The
target receives the case and its events; that revision is not dispatched again. See
[[../cases/automation/notifications]] for how to choose both intervals and verify the whole flow.

## Maintenance

Routine state rotates automatically. Use `routine edit` for definition changes and `routine log` for observed
run state. Look at the saved definition once after a change and test only what
can fail in it, as described in [[../cases/automation/operate]].
