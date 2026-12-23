import type { IncomingMessage, ServerResponse } from "node:http";
import {
  DictationFocusRequestSchema,
  DictationTranscribeRequestSchema,
  DictationTypeRequestSchema,
} from "@kou/protocol";
import { log } from "../../logger.js";
import type { PushChannelContext } from "./context.js";
import { attempt, decodeAudio, json, MAX_UPLOAD, readRequest, unavailable } from "./http.js";

/** A dictation failure keeps the shape of its answers: `{ ok: false, error }`. */
function answer(res: ServerResponse, run: () => unknown): Promise<true> {
  return attempt(res, 500, async () => json(res, 200, await run()), { ok: false });
}

/** Aborts when the client stops waiting, so nothing goes on for a request nobody reads. */
function closedSignal(res: ServerResponse): AbortSignal {
  const closed = new AbortController();
  res.on("close", () => closed.abort());
  return closed.signal;
}

export async function handleDictationRoutes(
  ctx: PushChannelContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  if (method !== "POST") return false;
  const { prepare, release, transcribe, foreground, focus, type } = ctx.opts.dictation ?? {};

  if (url.pathname === "/dictation/prepare") {
    if (prepare === undefined) return unavailable(res, "dictation");
    return answer(res, () => {
      void Promise.resolve(prepare()).catch((err: unknown) =>
        log.warn(
          `[dictation] local STT warm failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
      return { ok: true };
    });
  }

  if (url.pathname === "/dictation/release") {
    if (release === undefined) return unavailable(res, "dictation");
    return answer(res, () => {
      release();
      return { ok: true };
    });
  }

  if (url.pathname === "/dictation/transcribe") {
    if (transcribe === undefined) return unavailable(res, "dictation");
    const body = await readRequest(req, res, DictationTranscribeRequestSchema, undefined, MAX_UPLOAD);
    if (!body) return true;
    const audio = decodeAudio(res, body.audioBase64);
    if (!audio) return true;
    const filename = body.filename?.trim() || "dictation.wav";
    return answer(res, () => transcribe(audio, filename, { preview: body.preview === true, signal: closedSignal(res) }));
  }

  if (url.pathname === "/dictation/foreground") {
    if (foreground === undefined) return unavailable(res, "dictation");
    return answer(res, () => {
      const window = foreground();
      return { ok: true, window: Number.isInteger(window) && Number(window) > 0 ? window : null };
    });
  }

  if (url.pathname === "/dictation/focus") {
    if (focus === undefined) return unavailable(res, "dictation");
    const body = await readRequest(req, res, DictationFocusRequestSchema);
    if (!body) return true;
    return answer(res, async () =>
      (await focus(body.window))
        ? { ok: true }
        : { ok: false, error: "could not focus the target window" },
    );
  }

  if (url.pathname === "/dictation/type") {
    if (type === undefined) return unavailable(res, "dictation");
    const body = await readRequest(req, res, DictationTypeRequestSchema);
    if (!body) return true;
    const { text, ...options } = body;
    if (text.trim() === "") {
      json(res, 400, { error: "text is required" });
      return true;
    }
    return answer(res, () => type(text, { ...options, signal: closedSignal(res) }));
  }
  return false;
}
