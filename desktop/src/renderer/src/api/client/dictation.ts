import { bytesToBase64 } from "./codecs";
import type { SttTestResponse } from "./codecs";
import { KouApiVoice } from "./voice";

export class KouApiDictation extends KouApiVoice {
  async dictationPrepare(): Promise<void> {
    const response = await this.request("POST", "/dictation/prepare");
    if (!response.ok) await this.fail(response);
  }

  async dictationRelease(): Promise<void> {
    const response = await this.request("POST", "/dictation/release");
    if (!response.ok) await this.fail(response);
  }

  private async dictationRequest(
    path: string,
    json: Record<string, unknown>,
  ): Promise<SttTestResponse> {
    const response = await this.request("POST", path, { json, timeoutMs: 180_000 });
    if (response.status === 401) {
      await this.fail(response);
    }
    if (!response.ok) {
      let message = `error ${response.status}`;
      try {
        const body = (await response.json()) as { error?: unknown };
        if (typeof body.error === "string" && body.error.trim() !== "") message = body.error;
      } catch {
        // Keep the status text.
      }
      return { ok: false, error: message };
    }
    const body = (await response.json()) as { ok?: unknown; text?: unknown; error?: unknown };
    if (body.ok === true) {
      return { ok: true, text: typeof body.text === "string" ? body.text : "" };
    }
    return {
      ok: false,
      error: typeof body.error === "string" && body.error.trim() !== "" ? body.error : "error",
    };
  }

  async dictationInsert(
    audio: Uint8Array,
    filename: string,
    continuation = false,
  ): Promise<SttTestResponse> {
    return this.dictationRequest("/dictation/insert", {
      audioBase64: bytesToBase64(audio),
      filename,
      ...(continuation ? { continuation: true } : {}),
    });
  }

  async dictationTranscribe(audio: Uint8Array, filename = "dictation.wav", preview = false): Promise<SttTestResponse> {
    return this.dictationRequest("/dictation/transcribe", {
      audioBase64: bytesToBase64(audio),
      filename,
      ...(preview ? { preview } : {}),
    });
  }

  async dictationForeground(): Promise<number | null> {
    const response = await this.request("POST", "/dictation/foreground", { json: {} });
    if (response.status === 401) await this.fail(response);
    if (!response.ok) return null;
    const body = (await response.json()) as { window?: unknown };
    return typeof body.window === "number" && Number.isInteger(body.window) && body.window > 0
      ? body.window
      : null;
  }

  async dictationFocus(window: number): Promise<boolean> {
    const response = await this.request("POST", "/dictation/focus", { json: { window } });
    if (response.status === 401) await this.fail(response);
    if (!response.ok) return false;
    const body = (await response.json()) as { ok?: unknown };
    return body.ok === true;
  }

  async dictationType(
    text: string,
    continuation = false,
    window?: number | null,
  ): Promise<SttTestResponse> {
    return this.dictationRequest("/dictation/type", {
      text,
      ...(continuation ? { continuation: true } : {}),
      ...(typeof window === "number" ? { window } : {}),
    });
  }
}
