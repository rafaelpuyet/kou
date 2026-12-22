# Write

Situations: create a skill · add a case to one · correct a case · retire one.
Not covered: a user's operating decision ([[../manual/maintain]]) or a lasting fact ([[../memory/save]]).
The format: [[../../references/skills]].

Origin: 2026-10-27 — two sessions wrote the same case a week apart, under different words, in different families.

## Create or edit a skill

**When**: a repeated workflow or a confirmed correction shows a better tool action, diagnostic or verification
step, or the person asks to create, amend or retire a skill case.

**Before acting**: locate the skill with `skill`. Read `SKILL.md`, then `cases/index.md` complete,
then the candidate family complete. With no candidate, read the two nearest families to check for the same
situation under another name. If the working guidance already includes the correction, finish without editing.

**Steps**:
1. Decide, in this order: the case already exists → edit it. It shares the same preconditions as a family → new
   section there. Different preconditions → new family in the matching category. No category serves → new category,
   and you must be able to say why.
2. Write the case in the six blocks: when, before acting, steps, if it fails, before closing, escalate. Name
   the tool, the evidence it acts on, and what output to check. When a step depends on a user's procedure,
   give the reader the manual document or terms to find it.
3. Update the family's `Situations:` line in the same change.
4. Update `cases/index.md` if the list of families changed.
5. Read the file back. It came out if the section reads in order and the `Situations:` line names it.

**If it fails**: if the file changed after your read, load it again and check whether the correction is
already there. If a case genuinely conflicts with the latest evidence, determine which tool guidance works
and record why in `Origin:`. Refer a conflict about the user's procedure to [[../manual/maintain]].

**Before closing**: the family's `Situations:` line lists the case, and the index still matches the folders. A
family past eight situations or two hundred lines gets split by subtype in the same change.

**Escalate**: when the new case would relax a line in `## Limits`, or when the person wants a case written that a
secret or an unverified claim would be needed to follow.
