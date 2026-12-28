# Routine notifications

Situations: a source that changes on its own should open a routine run · a burst of messages should be
answered once · a collection or a case gets stuck.

## One trigger per routine

A routine with `notifications` has no clock: its schedule is `{ "kind": "events" }`. The intake
opens a routine run when a group closes; the routine's `prompt` is that run's assignment, and
`notifications.prompt` is only the recipe for reading the events. A routine on a schedule carries no collector. If you need a periodic summary and
event handling, create two routines: the scheduled one with a broad prompt, the event one with a narrow
prompt. Do not give the same routine both triggers.

## Choose the window

- `intervalMs` (required): how often the collector looks. It must be at most half the cooldown, so the
  collector sees another event before the window closes.
- `cooldownMs` (optional): silence after the last event of a group before its run starts. Without a
  cooldown, each event is its own case.
- `maxWaitMs` (optional, needs a cooldown): the longest a group waits from its first event. Whichever
  comes first, the cooldown or the cap, dispatches it.

A group is any key the source defines: a contact, a thread, an order. Different groups have independent
windows; one group never delays another.

## Collector contract

Put a Node `.mjs` collector in the data directory (`dataDir`) and set
`notifications.scriptPath` relative to it. Kou starts one execution per interval; the script fetches one
batch, writes it to stdout and exits. Give it one job: capture changes with their evidence. Tool actions
and messages belong to the run that reviews the case.

Use `KOU_NOTIFICATION_CURSOR` from the environment. Its first value is empty. Fetch what came after that
cursor and write one JSON object:

```json
{
  "cursor": "source-cursor-for-the-next-poll",
  "events": [
    {
      "id": "stable-source-id",
      "group": "contact-or-thread-key",
      "at": "2026-12-02T13:00:00Z",
      "snapshot": "the change, its preceding context and the commitments it affects"
    }
  ]
}
```

- `id` is stable and unique per source event. It is the deduplication key; a repeated id is ignored.
- `group` is optional. The same group shares one window and one run; without it, the event id is the
  case key, so each event gets its own run.
- `at` is the source timestamp. A late event with an old timestamp still enters; the window starts when
  the collector ingests it.
- Keep `snapshot` bounded (up to 4000 characters). Put what a fresh reader needs in it.

Use `events: []` after a confirmed empty fetch. If the fetch still fails after a few short
retries inside the script, exit nonzero with the cause on stderr: the cursor is not advanced, the next poll
looks again and the bound chat opens one turn to repair the collector. After a successful fetch Kou saves the events and advances the
cursor in the same transaction, so a restart never skips a batch.

The collector decides what to emit, including outgoing messages. Kou does not interpret the direction:
if the script emits what the user sent, that send also opens a routine run. Whoever configures the
script chooses that and accepts the extra run.

## Choose the target

`notifications.target` selects where a closed case goes. `isolated` is the default: it opens one routine
run for work that can proceed from the assignment and current sources. `session` queues one internal turn
in the routine's bound chat session when the event continues a conversation or needs a decision made there.
The collector supplies its evidence directly to the selected target, so there is no separate model
classification; a session turn follows normal chat delivery and needs no isolated run log.

## What happens to a case

A group opens one routine run when its window closes, or, with `target: "session"`, one internal turn in the
bound chat session. The case is claimed in the store before the target starts and released if it cannot
start, so two polls never work the same group. The target reads the case, the live source and the governing
procedure and acts only where the manual allows it. There is no classifier and no priority: the work may end
in silence. That revision is not dispatched again; a new event in the group opens a later revision.

## Save the setup

Call `routine` with `action: "create"`, the `prompt` for the event work, and:

```json
{
  "notifications": {
    "scriptPath": "collector.mjs",
    "target": "isolated",
    "intervalMs": 30000,
    "cooldownMs": 90000,
    "maxWaitMs": 600000,
    "prompt": "How to read this source: fields, order, what to keep whole and what to summarize."
  }
}
```

No `schedule` is needed, and `isolated` can be omitted. Read the definition back with `routine list`: the
schedule must be `{"kind": "events"}` and there must be no clock entry for it. The run reads the most recent 8 events;
earlier snapshots are clipped to 600 characters, so keep the state that matters in the newest one.

## After the run

The target receives the case with its `group`, `caseId`, `revision` and the recent events; there is no
lookup step and nothing to close. That revision is not dispatched again; a new event in the group opens a later revision. The work stays in
the target's session log.

A collection failure appears in the process log; the case waits for the next successful poll from the
confirmed cursor.

## Verify the workflow before relying on it

Run the collector code once with one matching event, from the source or from the fixture below, and look at the
cursor and the event it returns. Then create the routine and tell the person. The first case arrives when something
real comes in, so there is no state, log or folder to inspect before that.

```json
{
  "cursor": "fixture-1",
  "events": [
    {
      "id": "event-1",
      "group": "case-1",
      "at": "2026-11-26T12:00:00Z",
      "snapshot": "Test message one. The outcome still needs verification in the test destination."
    }
  ]
}
```

```js
import { readFile } from "node:fs/promises";

const batch = JSON.parse(await readFile(new URL("./fixture.json", import.meta.url), "utf-8"));
const cursor = process.env.KOU_NOTIFICATION_CURSOR;
console.log(JSON.stringify(cursor === batch.cursor ? { events: [] } : batch));
```

| Fixture | Expected result |
| :--- | :--- |
| Confirmed empty collection | No run and no model call. |
| Three events of the same group inside the window | One case, revision 3, one turn after `dueAt`. |
| Two groups interleaved | Two cases with independent `dueAt`; one turn each. |
| Event repeated with the same id | No duplicate and no revision change. |
| Late event with an old `at` | Ingested, and the window restarts from that ingest. |
| Source exits with failure | Cursor stays at the last successful fetch; the error shows in the process log. |
| Restart mid-window | `dueAt` is unchanged and the case still dispatches after it closes. |
