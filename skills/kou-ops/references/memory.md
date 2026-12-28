# Memory

Four files and one folder. Each holds one kind of thing, and a fact in the wrong file is a fact that will be
believed in the wrong context. `SOUL.md`, `MEMORY.md`, `USER.md` and the agenda live in
`<dataDir>/profiles/default/`; notes live in the memory folder (`memoryDir`, default `memory`), and the
journal under `journal/default/` inside it.

| What | File | Holds | Cap |
| :--- | :--- | :--- | :--- |
| Identity | `SOUL.md` | the personality the person asked for, empty by default | 5000 chars |
| Memory | `MEMORY.md` | what you know about the environment, as base knowledge | 2200 chars |
| Profile | `USER.md` | who the person is and what they prefer, as facts | 1375 chars |
| Journal | `journal/default/` | what was done each day, in hourly spans | none |
| Notes | the memory folder | semantic memory, one markdown per thing | none |

## What goes where

- Save facts that can change a later decision or answer. Keep reusable tool methods and verification in a skill,
  and the user's standing procedures and decisions in the manual.
- `SOUL.md` carries only the personality the person asked for, and starts empty. No operating rules, no project data, no tool instructions.
- `MEMORY.md` carries environment knowledge. No task records, no session history.
- `USER.md` carries declarative facts about the person, phrased as facts — "prefers short replies", never "always
  reply short". An imperative in the profile is read back as an order in a later session.
- The journal is written in the background, and Dreaming appends its own summary with `routine log` and
  `journal: true`. You do not write it from a live turn.

## How to edit

Search for the fact first and check the current note. If it is already present, finish. For an existing note, read
it with `memory` action `read` and `raw: true`, preserve the links, and pass its version to `memory` action `write`. When a write
reports a new version, read it again and decide whether the change still adds something.

Edit directly within the file's cap. If it is full, merge related entries or put durable detail in a linked note.

Write in one line what you want remembered, as a fact. A preference stated once in passing is not a standing rule —
record what happened, not what to avoid forever.

For a confirmed correction in a live turn, replace the superseded fact with the dated current one. The background
reviewer appends the dated correction and its evidence while preserving the original. Follow
[[../cases/memory/conflict]] for the version check and for conflicts that the evidence leaves unresolved.

Never invent a memory to fill a gap. A missing fact is answered as a question, not as a guess.

The person asking to forget something deletes it, without discussion.

## Notes and links

Semantic notes are Markdown files in the memory folder, one per topic, named descriptively. A note points at
another with a wikilink by its path inside the memory folder. Use `memory` action `list` to browse notes by folder and
`memory` action `read` to read a note with its references.

How the person writes to others has its own note per medium, such as email, messages or customer replies: the habits
seen, differences between contacts and two or three short real lines without private details. `USER.md` links to it,
and it is read before writing in their name. How they want to be spoken to stays in `USER.md`.

Before editing, moving or renaming a note, find what links to it and update those links. A broken link is a fact
that quietly disappears.

## What you see and what you do not

A successful profile write through `memory` refreshes the next turn. The current turn still has its
original snapshot. Read the source for recent edits, including changes made outside Kou.

Search memory and the manual with `query` for a phrase or ID, `keyword` for exact terms and `semantic`
for alternate phrasings. For a strict pattern, send only `regex` with the expression without delimiters.
For example, `{"action":"search","regex":"INV-[0-9]{4}"}` finds invoice codes. Matching ignores case
unless `ignoreCase` is false. Combining search modes ranks candidates from all supplied modes.

Search returns locations and fragments. Open the note with `memory` action `read` before relying on it. When it reports a
missing reference, read the missing context if you can locate it. Keep the claim unresolved when that context matters.

## Failing safe

- Unsure whether a detail has lasting value → leave it out.
- Unsure which of two facts governs → keep the record as it is and resolve the question when it matters.
- About to overwrite a note that others link to → update the links in the same change.
- Told to forget → delete, do not archive.
