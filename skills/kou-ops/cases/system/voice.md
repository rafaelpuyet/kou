# Voice

Situations: the person wants another voice · the voice stopped sounding right · an engine stopped working.
Not covered: any other setting ([[configure]]).
Engines and keys: [[../../references/configuration]].

Origin: 2026-10-27 — a voice was changed without confirming the language, and the reply came out in the wrong one.

## Change the voice

**When**: "I want you to speak with another voice", or the voice sounds wrong, cuts off, or reads numbers badly.

**Before acting**: ask the language first if it is not known — it picks the voice when none is named. Check which
engine is configured now, so you can say what changed from what.

**Steps**:
1. Set `voice.language`, and `voice.voice` only if the person named one. It came out if reading the file back shows
   both values.
2. Speak one short line with `speak` and attach the returned path in the `media` list of a `send_message`
   bubble, never as a `MEDIA:` marker in the text. It came out if the path is in the delivery and the file plays.
3. Say which voice is speaking now, in one phrase, and only then move on.

**If it fails**: every engine attempt fails and the result lists each concrete error. `phonon`
failing means its runtime, language model or voice could not download, the language or voice name is
not supported, or `ptts` could not run (network, platform or model error): say it in one phrase and let
the next call retry; the OpenAI-compatible engine (configured in the app) or a `voice.providers` entry
are the alternatives. An external engine that fails is the person's tool: report its stderr, never swap
silently. The settings test button runs only the selected engine, so a fallback does not hide it.

**Before closing**: the config shows the new values and one line was spoken with them.

**Escalate**: the person wants a voice whose tool is not installed; or the audio comes out in a language nobody
asked for.
