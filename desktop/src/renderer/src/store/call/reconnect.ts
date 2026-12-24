import type { KouApi } from "../../api/client";

const RETRY_MS = 2_000;
const ATTEMPT_MS = 5_000;
/** The server keeps the call open this long for the device that lost it. */
const RETURN_MS = 30_000;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const within = <T>(ms: number, work: Promise<T>): Promise<T> =>
  Promise.race([work, wait(ms).then(() => Promise.reject(new Error("timeout")))]);

function opened(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onclose = () => reject(new Error("closed"));
  });
}

/** Takes the device back to its call; nothing once the call is over or time runs out. */
export async function returnToCall(api: KouApi, callId: string, active: () => boolean): Promise<WebSocket | null> {
  const limit = Date.now() + RETURN_MS;
  while (active() && Date.now() < limit) {
    let ws: WebSocket | undefined;
    try {
      const status = await within(ATTEMPT_MS, api.callStatus());
      if (status.callId !== callId) return null;
      const ticket = await within(ATTEMPT_MS, api.issueTicket("call-live"));
      if (!active()) return null;
      ws = new WebSocket(api.callLiveUrl({ resume: callId, ticket }));
      await within(ATTEMPT_MS, opened(ws));
      if (active()) return ws;
      ws.close();
      return null;
    } catch {
      if (ws) {
        ws.onclose = null;
        ws.close();
      }
      await wait(RETRY_MS);
    }
  }
  return null;
}
