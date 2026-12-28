// Concise English templates for USER/MEMORY: declarative facts, never commands (imperatives get
// read as directives).

// SOUL cap: personality is the one file with a fixed budget, whatever the window.
export const SOUL_MAX_CHARS = 5_000;
export const USER_MAX_CHARS = 1375;
export const MEMORY_MAX_CHARS = 2200;

/** `kou.config.json › memory`; fall back to the defaults above. */
export interface MemoryLimits {
  user?: number;
  memory?: number;
}

/** `SOUL.md` starts empty: it only holds the personality the person asks for. */
export const SOUL_TEMPLATE = "";

/** Default `SOUL.md` of the releases up to 0.2.0. A copy nobody edited is emptied, because the
 * system prompt now carries that text and its old voice rules contradict the new ones. */
export const SHIPPED_SOUL_SHA256 = "9a27c416ddfddabb8d933f3f0a4f375133ad234d87f587ee348588e29b26d56b";

export const USER_TEMPLATE = `# User Profile

What a stateless model must know about the user to work well from the first turn. Declarative facts, not
instructions: "User prefers X", never "Always do X" (imperative phrasing gets re-read as a directive later).
Keep it current and within the character budget.

## Identity

- Name: <ask the user>
- Location / timezone: <ask the user>
- Language: <the language the user writes in>
- Role / work: <ask the user>

## Communication preferences

- <no data yet>

## People

- <no data yet — the names they use: who each one is and how they matter>

## How to work with them

- <no data yet — autonomy level, what to confirm first, standing conventions>

## Standing rules

- <no data yet — hard limits stated as facts>
`;

export const MEMORY_TEMPLATE = `# Agent Memory

Base knowledge the agent must have about itself and its environment: what it does, how it works, and where things
live. Declarative facts — not rules and not a user profile. Keep it conservative and consolidated.

## What this agent does

- <no data yet — recurring jobs, the projects it runs, the kind of work it handles>

## How it works

- <no data yet — key systems, services, endpoints, and where their documentation lives>

## Environment

- <no data yet — machine, backends, where the workspace lives, notable paths>

## Standing facts

- <no data yet — things true across sessions that don't belong to a single task>
`;



