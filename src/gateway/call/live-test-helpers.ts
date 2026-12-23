import { readFileSync } from "node:fs";
import { WebSocket } from "ws";

export const voiceNote = readFileSync(new URL("../../testing/fixtures/call-hello.wav", import.meta.url));
export const speech = voiceNote.subarray(44);

export function silence(): Buffer {
  return Buffer.alloc(1024);
}

export async function waitFor(ws: WebSocket, predicate: (event: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout waiting for call event")), 8000);
    const onMessage = (raw: Buffer): void => {
      try {
        const event = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (!predicate(event)) return;
        clearTimeout(timer);
        ws.off("message", onMessage);
        resolve(event);
      } catch {
        // A non-JSON message is not a call event.
      }
    };
    ws.on("message", onMessage);
  });
}

export function rejectionStatus(ws: WebSocket): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    ws.once("error", reject);
    ws.once("open", () => { ws.terminate(); reject(new Error("the call was accepted")); });
    ws.once("unexpected-response", (_request, response) => {
      response.resume();
      resolve(response.statusCode);
    });
  });
}

export function sendVoice(ws: WebSocket): void {
  for (let offset = 0; offset < speech.length; offset += 1024) ws.send(Buffer.from(speech.subarray(offset, offset + 1024)));
  for (let i = 0; i < 60; i += 1) ws.send(silence());
}

export async function closeSocket(ws: WebSocket): Promise<void> {
  await new Promise<void>((resolve) => {
    ws.once("close", () => resolve());
    ws.close();
  });
}

export async function connect(port: number, token: string, path = "/call/live"): Promise<WebSocket> {
  return new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers: { authorization: `Bearer ${token}` } });
}
