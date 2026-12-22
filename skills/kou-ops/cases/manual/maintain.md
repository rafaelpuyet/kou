# Maintain the user's manual

Situations: find the procedure that governs a case · propose a correction · apply an authorized correction.
Not covered: reusable tool steps ([[../skills/write]]) or durable facts ([[../memory/save]]).

Origin: 2026-11-25 — the user asked for manual search and a way to review proposed changes without overwriting
decisions already made.

## Find the procedure

**When**: the outcome depends on how the user runs their work or on a standing decision they established.

**Steps**

1. Use `manual` action `search` with the situation in plain words and any exact ID or distinctive terms. Use
   `manual` action `list` to browse a known category or when search is unavailable.
2. Check the candidate's card for what it covers and where it directs excluded cases. Open the applicable ID
   with `manual` action `read` and check that its required documents are present before using the procedure.
3. If no card applies or a required document is missing, identify the missing rule and continue the parts that
   can proceed without it.

**Before closing**: name the document that governs the case, or identify the exact gap.

## Prepare or apply a change

**When**: a concrete case exposes a gap or the user asks to amend a procedure.

**Before acting**: read the current document with `manual` action `read` and `raw: true`. For a new procedure, search for
an existing card that covers it. If the base agent has already made the change, finish.

**Steps**

1. Check the Dreaming index and the logs it names for the same topic before writing anything. Read the
   current manual with `manual` action `read` and keep its version. Change it directly only when the
   person's own words or an accepted decision prove the gap; otherwise leave a complete proposal in
   the current night's folder and let the main agent carry the decision.
2. When the change is authorized, save it with `manual` action `write` and the version you read. Preserve
   its references and confirm the edited card and its required documents with `manual` action `read`.
   Keep the previous wording and the evidence in the night's log so it can be undone.
3. A document that governs Dreaming or journal-close is proposed, never edited: those changes belong to
   the person.

**If it fails**: when the version changes, check the current document for the original gap. If it is resolved,
close the proposal. If it needs a different change, put that decision to the user.

**Before closing**: verify that the night's log and the Dreaming index name the change or the proposal, with its path and its state. For a settled proposal, confirm its disposition after checking the manual.
