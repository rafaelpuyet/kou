# Operate a workflow

Situations: save or test a routine definition · diagnose a missed or incorrect run.
Tool behavior and worker state: [[../../references/automation]].
For incoming changes that feed a routine, use [[notifications]].

## Save and test the definition

**When**: an automation needs a definition or a change to its configuration.

**Before acting**: use `routine list` for the saved definition, including its schedule, attached skills,
script, and notification settings. Test the source access on a representative record or fixture.

**Steps**: supply `name` and `schedule` to `routine create`, with the appropriate `message`, `prompt`, or
`script` fields from [[../../references/automation]]. To change a definition, use `routine edit` for its exact
name. For `notifications` set up and test the collector using [[notifications]]. Confirm that the saved
definition uses the intended local time and source. Pass a specific case in the text of a `todo` instead of
putting that case's data in the recurring prompt; when the case belongs to a person or a group, point the item
at its record with `set/identifier`. The todo handoff puts the durable work in `content` and the dated evidence in `context` and
guards a change with `updatedAt`.

**If it fails**: look for a saved validation error in the tool result or a failed execution in
`<dataDir>/cron/executions/<routine>.jsonl`. Before retrying a live run, check the destination for any
effect from the earlier attempt. A source error is distinguishable from a confirmed empty result.

**Before closing**: verify a literal reminder's time in the person's timezone and preview the text with
`routine run`. For a worker, exercise a qualifying case, an unchanged source, and an unavailable source, using
fixtures or an authorized read-only source. Manual `routine run` executes scripts and model actions for real.
For a todo handoff, check that the receiving model runs, reads the current item, and changes that item
only when the closing or handoff condition applies. A task's `nextCheckAt` opens an isolated ephemeral progress
review batch for its bound chat session, not an ordinary chat turn, independently of a busy chat and distinct from
its `due` deadline and from routine delivery. The bound session provides reference and receives delivery,
approvals and calls; history is consulted only when needed. It is not a stored routine job and creates no new
tool or notification route. If there is a script gate,
test with and without qualifying evidence. Verify the actual result at the destination and check delivery or silence separately.

## Diagnose a missed or incorrect run

**When**: work stayed open, a promised delivery is absent, or a run returned the wrong result.

**Steps**: trace one source record. Compare the live schedule and target name from `routine list`, the execution
entry, the prior worker's `routine get_state`, and any `todo` with that record ID. For notification intake,
check the case the turn received for evidence and revision, and the run log for a collection error. A missing event points to collection
or the poll interval. A stored case routed too late points to the cooldown or the collector interval. A correct case handled
incorrectly points to the assignment, the domain skill, or the governing procedure. Use [[../manual/maintain]]
for a procedure change. A gate can delay todos when it suppresses an otherwise empty model run.

**Before closing**: confirm the correction on the same kind of case and inspect the real effect, not just the
tool's successful response. Check channel delivery before repeating a notice whose status is uncertain.
