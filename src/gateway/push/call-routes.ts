import { createReadStream, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { monoAudio } from "../call/mono.js";
import { callAudioPath } from "../call/recording.js";
import { takeSentences } from "../call/sentences.js";
import { bearer } from "./auth.js";
import type { PushChannelContext } from "./context.js";
import { spokenText } from "../../voice/spoken-text.js";
import { json, MAX_AUDIO_UPLOAD, readBytes } from "./http.js";
import { sessionForRoute } from "./session.js";
import { transcribeSafely } from "./voice-uploads.js";

export async function handleCallRoutes(
  ctx: PushChannelContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  if (method === "GET" && url.pathname === "/call/status") {
    const device = ctx.devices.auth(bearer(ctx, req))?.id;
    const busy = ctx.live?.busy(device) ?? false;
    const callId = ctx.live?.callOf(device);
    const ringing = ctx.calls.isRingingAny();
    json(res, 200, { available: ctx.live !== null && !busy, busy, ringing, ...(callId !== undefined ? { callId } : {}) });
    return true;
  }
  if (method === "GET" && url.pathname === "/call/audio") {
    const path = callAudioPath(ctx.opts.dataDir ?? "data", url.searchParams.get("id") ?? "");
    const stored = path === undefined ? undefined : statSync(path, { throwIfNoEntry: false })?.size;
    if (path === undefined || stored === undefined) {
      json(res, 404, { error: "Call recording unavailable" });
      return true;
    }
    const { size, stream } = url.searchParams.get("mono") === "1"
      ? await monoAudio(path, stored)
      : { size: stored, stream: (start: number, end: number) => createReadStream(path, { start, end }) };
    const range = req.headers.range;
    const match = range?.match(/^bytes=(\d*)-(\d*)$/);
    let start = 0;
    let end = size - 1;
    if (range !== undefined) {
      if (match === null || match === undefined || size === 0) {
        res.writeHead(416, { "content-range": `bytes */${size}`, "accept-ranges": "bytes" });
        res.end();
        return true;
      }
      if (match[1] === "") {
        const suffix = Number(match[2]);
        if (suffix <= 0) {
          res.writeHead(416, { "content-range": `bytes */${size}`, "accept-ranges": "bytes" });
          res.end();
          return true;
        }
        start = Math.max(0, size - suffix);
      } else {
        start = Number(match[1]);
        end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
      }
      if (start >= size || start > end) {
        res.writeHead(416, { "content-range": `bytes */${size}`, "accept-ranges": "bytes" });
        res.end();
        return true;
      }
    }
    const partial = range !== undefined;
    res.writeHead(partial ? 206 : 200, {
      "content-type": path.endsWith(".wav") ? "audio/wav" : "audio/ogg",
      "content-length": String(end - start + 1),
      "accept-ranges": "bytes",
      ...(partial ? { "content-range": `bytes ${start}-${end}/${size}` } : {}),
      "cache-control": "private",
    });
    const audio = stream(start, end);
    res.on("close", () => audio.destroy());
    audio.on("error", () => res.destroy()).pipe(res);
    return true;
  }
  if (method === "POST" && url.pathname === "/call") {
    const callTurn = ctx.opts.callTurn;
    if (callTurn === undefined) {
      json(res, 503, { error: "call mode is not configured" });
      return true;
    }
    const sessionId = sessionForRoute(ctx, res, url.searchParams.get("sessionId") ?? undefined);
    if (sessionId === undefined) return true;
    const rawName = url.searchParams.get("name") ?? "call.m4a";
    const name = rawName.replace(/[^\w.\- ]+/g, "_").slice(-80) || "call.m4a";
    const bytes = await readBytes(req, MAX_AUDIO_UPLOAD);
    if (bytes.length === 0) {
      json(res, 400, { error: "empty audio" });
      return true;
    }
    const text = await transcribeSafely(ctx, bytes, name);
    if (text === null) {
      json(res, 422, { error: "the audio could not be transcribed" });
      return true;
    }

    const closed = new AbortController();
    res.on("close", () => closed.abort());
    res.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
      connection: "keep-alive",
    });
    const send = (event: unknown): void => {
      if (closed.signal.aborted || res.writableEnded) return;
      res.write(`${JSON.stringify(event)}\n`);
    };
    send({ type: "transcript", text });
    ctx.queue.push({ kind: "user", sessionId, text });

    let carry = "";
    let spoken = false;
    let audioChain: Promise<void> = Promise.resolve();
    const speakSentence = (sentence: string): void => {
      const speak = ctx.opts.callSpeak;
      const words = spokenText(sentence);
      if (speak === undefined || closed.signal.aborted || words === "") return;
      spoken = true;
      audioChain = audioChain
        .then(async () => {
          if (closed.signal.aborted) return;
          try {
            const audio = await speak(words);
            send({ type: "audio", format: "wav", data: Buffer.from(audio).toString("base64") });
          } catch (err) {
            send({
              type: "error",
              message: `voice: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
        })
        .catch(() => undefined);
    };
    const drain = (flush = false): void => {
      const { sentences, rest } = takeSentences(carry);
      carry = flush ? "" : rest;
      for (const sentence of sentences) speakSentence(sentence);
      if (flush && carry.trim() !== "") speakSentence(carry.trim());
    };
    const onTextDelta = (delta: string): void => {
      if (closed.signal.aborted || delta === "") return;
      send({ type: "text", delta });
      carry += delta;
      drain();
    };

    let finalText = "";
    try {
      finalText = await callTurn(text, { signal: closed.signal, onTextDelta, sessionId });
    } catch (err) {
      if (!closed.signal.aborted) {
        send({ type: "error", message: err instanceof Error ? err.message : String(err) });
      }
    }
    if (!closed.signal.aborted) {
      if (carry.trim() !== "") {
        const last = carry.trim();
        carry = "";
        speakSentence(last);
      }
      if (!spoken && finalText.trim() !== "") speakSentence(finalText.trim());
      await audioChain;
      if (finalText.trim() !== "") ctx.queue.push({ kind: "message", sessionId, text: finalText });
      send({ type: "done", text: finalText });
      res.end();
    }
    return true;
  }
  return false;
}

