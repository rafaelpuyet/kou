# Configure

Situations: change a setting · add an MCP server · change a model profile or a provider.
Not covered: the voice ([[voice]]), connecting Gmail or Calendar ([[integrations]]), writing a skill ([[../skills/write]]). Permissions by tool/action and
model profiles are also editable from Settings in the app; those changes apply immediately without restarting and refresh the active run's capabilities (vision, audio, video, documents/PDF). A session's model profile is chosen from the chat's selector and applies from the next turn.
`kou.config.json` stays editable with the file tools for every key, including those blocks.
The setting surface: [[../../references/configuration]].

Origin: 2026-10-27 — the settings were answered from memory, and a key that did not exist was promised twice.

## Change a setting

**When**: the person asks to change how kou runs — model profiles, providers, permissions (per tool or action),
shell patterns, channels, MCP servers, curator, subagent limits, memory budgets.

**Before acting**: name the setting and the value out loud. Confirm the key exists in `kou.config.example.json` or
`.env.example`. If it needs a secret you do not have, stop there.

**Steps**:
1. Read the file you are about to change — `kou.config.json` or `.env` — and locate the key. `kou.config.json` is
   editable with `read`, `write` and `edit`. It came out if you can quote the key and the value it holds now.
2. Write the smallest diff. Keep the `$comment` keys around the block. It came out if reading the file back shows
   the new value.
3. Say what it changes and when it applies: most settings hand-edited in `kou.config.json` wait for the next
   server restart from the desktop app or host; voice applies on the next call; permissions and model
   profiles saved from the app apply immediately (a session's profile from the next turn), and profile
   changes refresh the active run's capabilities without a restart.

**If it fails**: a key that is not in the example does not exist — say so instead of inventing one. A file that
will not parse is a broken start: restore the previous content before doing anything else.

**Before closing**: the value was read back from disk and the reply names the setting, its new value and when it
takes effect. Without the read-back it is not done.

**Escalate**: a missing secret; a change that would drop memory, sessions, skills or the backlog.
