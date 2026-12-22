# kou-ops

The technical reference for configuring and diagnosing Kou. Its cases cover routine and notification setup,
tool arguments, official Google integrations (Gmail and Calendar, read-only), and maintenance formats for
skills, memory, and the user's manual.

## Structure

```
kou-ops/
├── SKILL.md                    # behaviour, scope, limits (loaded when the skill activates)
├── cases/
│   ├── index.md                # which family of situations
│   ├── automation/             # operate.md, notifications.md
│   ├── system/                 # configure.md, extend.md, integrations.md, voice.md
│   ├── skills/                 # write.md
│   ├── memory/                 # save.md, conflict.md
│   └── manual/                 # maintain.md
└── references/
    ├── configuration.md        # settings, paths, voice engines
    ├── extensions.md           # MCP servers, local scripts and codemode, with an example
    ├── memory.md               # SOUL, USER, MEMORY, journal, notes
    ├── automation.md           # routines, backlog, silence
    └── skills.md               # the skill format
```

## Install

Copy the folder into kou's shared skills dir (code root, versioned):

```
<repo>/skills/kou-ops/
```

All sessions share it. Kou looks for the installation copy in `<dataDir>/profiles/default/skills` before
falling back to `<repo>/skills`. At startup, an unmodified installed copy is refreshed from the shipped
version. A locally edited copy stays in place. Check the path returned by `skill view` to see which copy a
session reads.

## Use

Load it with `skill` (`action: "view"`, `name: "kou-ops"`) to look up a setup, troubleshooting procedure,
or exact argument. Follow `cases/index.md` from the returned skill path.

## Notes

- Cross-platform (Windows/Linux/Docker); no absolute paths.
- `references/automation.md` documents todo handoffs and routine state.
- The system prompts give the operating behavior. The reviewer can read this skill and writes changes to
  installed skills within its scope.
