# Conflict

Situations: the new fact contradicts a recorded one · it is unclear which of the two governs.
Not covered: saving a fact nobody contradicts ([[save]]).
What each file holds: [[../../references/memory]].

Origin: 2026-10-27 — two versions of the same preference stood for a month, and the older one won because it was
read first.

## Resolve a contradiction

**When**: what the person just said does not match what is written about them, their environment or their
preferences.

**Before acting**: retrieve the current note and the person's words that conflict with it. If the current note
already records the change, finish.

**Steps**:
1. Identify which fact governs from the wording, date or explicit correction. Check that both facts concern the
   same person, place and time before treating them as contradictory.
2. In a live turn, when the user's correction clearly supersedes a fact, replace that fact with the dated
   current record and acknowledge the correction briefly. In background review, append a dated correction
   explaining what now applies and why, preserving the earlier entry. Save the applicable edit using the
   version from the raw `memory` action `read`.
3. When the evidence leaves the decision open, keep the note as it is. The assistant can resolve a conflict
   that affects a live case with the user.

**If it fails**: if the file changed since the read, inspect the new version before deciding whether a
correction is still needed.

**Before closing**: read back the note and check that it identifies what is current. If the question stays open,
leave the note intact.

**Escalate**: the two facts belong to different people, or one of them belongs to identity or environment memory
rather than the person, or one is load-bearing for a case that is currently open.
