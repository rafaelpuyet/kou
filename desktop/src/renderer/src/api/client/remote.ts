import { translateNow } from "../../i18n";
import { KouApiMedia } from "./media";
import { parseRoutine, parseTunnelStatus, parseUpdateStatus } from "../models";
import type { Routine, TunnelStatus, UpdateStatus } from "../models";

export class KouApiRemote extends KouApiMedia {
  async answer(requestId: string, side: string, signature?: string, credentialId?: string, automatic?: boolean): Promise<void> {
    const response = await this.request("POST", "/answer", {
      json: { requestId, side, ...(signature ? { signature } : {}), ...(credentialId ? { credentialId } : {}), ...(automatic ? { automatic } : {}) },
    });
    if (response.status !== 200) await this.fail(response);
  }

  async answerQuestion(id: number, answer: string | string[] | null): Promise<void> {
    const response = await this.request("POST", "/answer", { json: answer === null ? { id, cancel: true } : Array.isArray(answer) ? { id, answers: answer } : { id, answer } });
    if (response.status !== 200) await this.fail(response);
  }

  async answerQuestionAudio(id: number, audio: Uint8Array): Promise<string> {
    const response = await this.request("POST", "/answer/audio", {
      query: { id: String(id), name: "voice.wav" },
      bytes: audio,
      headers: { ...this.authHeaders(), "content-type": "audio/wav" },
      timeoutMs: 180_000 + this.uploadTimeoutFor(audio.length),
    });
    if (response.status !== 200) await this.fail(response);
    const body = (await response.json()) as { answer?: unknown };
    if (typeof body.answer !== "string" || !body.answer.trim()) {
      throw new Error(translateNow("error.emptyAnswer"));
    }
    return body.answer;
  }

  async registerDeviceKey(publicKey: string): Promise<void> {
    const response = await this.request("POST", "/devices/key", { json: { publicKey } });
    if (response.status !== 200) await this.fail(response);
  }

  async tunnel(): Promise<TunnelStatus | null> {
    const response = await this.request("GET", "/tunnel");
    if (response.status === 404) return null;
    if (!response.ok) await this.fail(response);
    return parseTunnelStatus(await response.json());
  }

  async setTunnel(enabled: boolean): Promise<TunnelStatus> {
    const response = await this.request("POST", "/tunnel", { json: { enabled } });
    if (!response.ok) await this.fail(response);
    return parseTunnelStatus(await response.json());
  }

  async serverUpdate(refresh = false): Promise<UpdateStatus> {
    const response = await this.request("GET", "/update", {
      query: refresh ? { refresh: "1" } : undefined,
    });
    if (!response.ok) await this.fail(response);
    const parsed = parseUpdateStatus(await response.json());
    if (!parsed) throw new Error(translateNow("error.updateStatusEmpty"));
    return parsed;
  }

  async applyServerUpdate(): Promise<UpdateStatus> {
    const response = await this.request("POST", "/update", { json: {} });
    if (response.status !== 202) await this.fail(response);
    const parsed = parseUpdateStatus(await response.json());
    if (!parsed) throw new Error(translateNow("error.updateStatusEmpty"));
    return parsed;
  }

  async routines(): Promise<Routine[]> {
    return this.routineList(await this.request("GET", "/routines"));
  }

  /** An empty profile makes the routine follow its session again. */
  async setRoutineProfile(id: string, profile: string): Promise<Routine[]> {
    return this.routineList(await this.request("POST", "/routines/profile", { json: { id, profile } }));
  }

  private async routineList(response: Response): Promise<Routine[]> {
    if (!response.ok) await this.fail(response);
    const body = (await response.json()) as { routines?: unknown };
    return Array.isArray(body.routines) ? body.routines.map(parseRoutine) : [];
  }
}
