import { KouApiVault } from "./vault";
import { parseSessionList, parseSetupState } from "../models";
import type { Session, SetupSession, SetupState } from "../models";

/** The server gives a reply 90 s. */
const REPLY_TIMEOUT_MS = 120_000;
const PROBE_TIMEOUT_MS = 60_000;

export class KouApiSetup extends KouApiVault {
  /** Null on a server that does not keep the first run. */
  async setupState(): Promise<SetupState | null> {
    const response = await this.request("GET", "/setup");
    if (response.status === 404) return null;
    if (!response.ok) await this.fail(response);
    return parseSetupState(await response.json());
  }

  async setupMessage(text: string): Promise<SetupState | null> {
    const response = await this.request("POST", "/setup/message", { json: { text }, timeoutMs: REPLY_TIMEOUT_MS });
    if (!response.ok) await this.fail(response);
    return parseSetupState(await response.json());
  }

  async setupFinish(sessions: SetupSession[]): Promise<Session[]> {
    const response = await this.request("POST", "/setup/finish", { json: { sessions } });
    if (!response.ok) await this.fail(response);
    return parseSessionList(await response.json());
  }

  /** Asks a linked provider's model for a real answer. */
  async probeModel(provider: string, model: string): Promise<{ ok: boolean; error: string }> {
    const response = await this.request("POST", "/providers/probe", { json: { provider, model }, timeoutMs: PROBE_TIMEOUT_MS });
    if (!response.ok) await this.fail(response);
    const body = (await response.json()) as { ok?: unknown; error?: unknown };
    return { ok: body.ok === true, error: typeof body.error === "string" ? body.error.trim() : "" };
  }
}
