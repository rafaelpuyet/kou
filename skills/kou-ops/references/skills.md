# Skill format

A skill teaches a repeatable capability. It says when to use a tool, what to confirm, which action to take,
and how to verify the result. When a step needs the user's procedure or a standing decision, point to the
manual so the reader gets the current authority. Look up lasting facts and preferences in memory.

## Structure

```
skills/<skill>/
  SKILL.md                     behaviour, scope, limits. Points at the case index.
  references/                  information with no trigger, grouped by theme.
    billing/
      payment-tool.md
  cases/
    index.md                   one line per family, grouped by category.
    money/                     category
      past-due.md              family
    clients/
      signups.md
```

Three layers, three jobs. `SKILL.md` answers "is this the skill for me". `cases/index.md` answers "which family".
`cases/<category>/<family>.md` answers "what exactly do I do".

Categories and families always exist, even for a skill with one situation. A loose file in `cases/` is a file
nobody will ever group.

## Names

- **Category** is the folder: a domain noun — money, clients, classes.
- **Family** is the file: situations that share the same preconditions.
- **Case** is the section: the unit that opens, proceeds and closes.
- Names are descriptive and stable, because links point at them.

## SKILL.md

```markdown
---
name: <kebab-case>
description: "<what it covers>. Use for: <objects, in the user's words>. Not for: <the three nearest wrong owners>."
---

# <Name>

<What this skill is, in two or three lines.>

## When it applies
<The real trigger: how you recognise this skill is the one.>

## How it works
<The stance: what is always done, what is never delegated, how a decision is made. No steps.>

## Limits
- never <action>.
- stop before <irreversible action>.

## Before any case
<Optional, five lines at most. Conditions every situation here shares. No procedure.>

## Cases
Situations live in [[index]]. Read it before improvising in this domain.
```

Never in `SKILL.md`: the list of cases, the list of categories, any procedure, the detail of any system, tone.
Those go to `cases/` or `references/`.

The `description` is one physical line and it is the only thing read before the skill loads. Put the positive
trigger first: the exclusion is longer and may not be seen whole.

`## Limits` holds at most twelve lines. A case inherits them and may only tighten them, never relax one.

`## Before any case` exists for conditions that belong to every situation — checking whether the same person
already wrote on another channel, for instance. If it starts having steps, it is a case.

## cases/index.md

```markdown
# Cases — <skill>

## money
- [[past-due]] — first instalment, second instalment, promise to pay.
- [[transfers]] — unassigned, wrongly assigned, one payment for two instalments.
```

One line per family: the link, then in a few words what it holds. Headings are the real folders: no folder, no
heading.

The index lists families, not cases. That is what keeps it a screen when the skill holds hundreds of situations.

Update it in the same change that adds or removes a family. If the index and the files disagree, the files win.

## cases/<category>/<family>.md

```markdown
# Past due

Situations: first instalment · second instalment · promise to pay.
Not covered: transfers with no invoice ([[transfers]]), refunds ([[refunds]]).
Wins over: [[transfers]] — once a notice is out, this family decides.
Payment tool fields: [[../../references/billing/payment-tool]].
Governing thresholds: open the user's collection procedure with `manual` action `read`.

Origin: 2026-10-24 — a member paid, still showed as overdue, and the chain was improvised
on WhatsApp for the third time that month.

## First instalment
...
```

- `Situations:` is the family index. Update it in the same change as the section: it is what tells the next writer
  that the situation already exists under other words.
- `Not covered:` with a link is half the work against duplication.
- `Wins over:` declares precedence, one direction, when two families can both apply.
- `Origin:` is the dated fact that made the family necessary.

## A case

Six blocks, in prose. The order is the order you think in.

```markdown
## <situation name>

**When**: the symptom, in the words it appears in the real world.

**Before acting**: what must be confirmed, and what would stop you.

**Steps**: in order. Each says what is done, with which tool, and how you know it came out.

**If it fails**: the detour, next to the step that can fail.

**Before closing**: the closing condition. Without it, it does not close.

**Escalate**: when to stop and ask, and what to bring to the question.
```

`When`, `Steps` and `Before closing` are always there. An instant case has no `Escalate`; a case that mutates
nothing has no `If it fails`.

A step that acts says what you saw to consider it done — "the payment shows the date and the amount", "the message
is in the thread with a timestamp". If you cannot see it, the step did not pass: take the detour. Without that the
case becomes a narrative, and the agent believes it did something it did not.

A step that mutates records in the backlog note the id it touched and the value it had before (`prev: 4821
plan=8`). That is the only thing an undo can be built from.

When the product of a case is a decision — a request with no target, a refund to approve or reject — `Steps` are
the questions that must be answered and `Before closing` requires the decision written with its recipient.

## State

A case that lasts says so above the steps:

> **Lasts**: until the person pays or replies. Resumes where it stopped.

Keep case-specific state in the backlog item. Record the skill and case, the step it stopped at, and `prev` for
a verified change. The optional `due` field records the deadline; `nextCheckAt` requests the next progress
review for the item's bound chat session — an isolated ephemeral batch, not an ordinary chat turn — distinct from
the deadline. The bound session provides reference and receives delivery, approvals and calls; history is queried
only when needed. A timed execution needs a routine schedule.

When a situation affects several people — a cancelled class with three attendees — open one item per person. The
case does not close until all of them close.

## Closing

Three endings, plus one line of what happened:

- **done** — what the case was written for happened, and the step that produced it left the proof.
- **nothing** — it was checked and there was nothing to do.
- **undone** — what an earlier step did was reversed from the `prev` it recorded.

Put the verified outcome in run state when it matters to later runs. Close the completed queue item with
`todo delete`. Keep the reusable case definition in the skill and edit it when superseded; do not copy it to a second file.

## Find

1. Load the skill by its description.
2. Read `[[index]]` whole — it is one screen.
3. Read one family entirely; its `Situations:` line picks the case.
4. If the family says it does not cover this, follow its link.

Two or three reads. Never the whole book.

## Execute

Work the steps in order. In each: re-read the datum you are about to act on, act, look at the result, and record
`prev` if it mutated. If the result is not what the step expects, take that step's detour. Never skip a step
because it "obviously passed", and never act on a datum read before the last wait.

## Resume

1. Read the backlog item: title, step, date, due, `prev`. That is all the memory there is.
2. Re-read the family from the file. Never from a copy: it may have changed.
3. Go to the recorded step and read that step and the one that held.
4. Re-run nothing earlier, except to re-read the datum you are about to touch.
5. Being late is normal and is not evidence: run the step anyway, because it re-reads the world. Never take the
   "no reply" branch because a date passed; take it because of what you see.
6. If the note is missing or the step no longer exists: start from the read-only steps; if the first one mutates,
   ask.

## Write

Read first, always in this order: `SKILL.md`, then `cases/index.md`, then the candidate family. With no candidate,
read the two nearest families to prove this is not the same thing under another name.

Then decide, and stop at the first that applies:

- The situation already exists, perhaps in other words → edit that one.
- It shares the same `Before acting` as an existing family → new section in that family. Different preconditions
  mean a different family, however similar the steps.
- It needs a new family → in the matching category. If no category serves, create the category.
- A new category is the last resort, and the reason cannot be "it is different".

When writing, re-read the file at that moment and keep corrections already present. Update the family's
`Situations:` line and update the index if the list of families changed. If the new case contradicts
existing tool guidance, resolve it from the evidence and say why in `Origin:`. Refer a change in the user's
procedure to the user for a decision.

## Grow

- Split a family past eight situations or two hundred lines, by subtype — never by volume or date.
- Split a category when describing it needs an "and".
- Links are written by file name, so moving a family into a category breaks nothing.

## Style

- Short sentence, one idea. Second person, verb first. "Load this when…", "Never send…", "Stop before…".
- Every line changes a behaviour; a line that does not change what is done gets deleted.
- The rule carries its reason, attached with a dash. A rule without a reason is applied from memory and applied
  wrong.
- The counterexample goes in parentheses and quotes, when it clarifies anything.
- Facts, not adjectives. Observable behaviour, not values: "re-read the payment before assigning it".
- Never repeat what the system prompt, SOUL, USER or AGENTS.md already say.
- Do not address the person through a skill. It is instruction for the agent.
- Length is the enforcement: twelve limits get read, thirty get skipped. What grows moves to another file.
- Examples belong in `references/`, and only when the exact text is the deliverable — a message that goes to a
  person, the format of a document.
