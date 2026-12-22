import { translateNow } from "../../i18n";
import { apiErrorText } from "../../lib/serverText";
import { ApiError, TimeoutError, UploadCancelled } from "./errors";
import { KouApiChat } from "./chat";
import type { TodoSummary } from "../models";

export class KouApiMedia extends KouApiChat {
  protected uploadTimeoutFor(bytes: number): number {
    if (bytes <= 0) return this.timeouts.uploadFloor;
    const total = this.timeouts.uploadFloor + Math.ceil(bytes / (200 * 1024)) * 1000;
    return Math.min(total, this.timeouts.uploadCeiling);
  }

  async compose(options: {
    sessionId?: string;
    image: { bytes: Uint8Array; name: string; mime: string };
    audio?: { bytes: Uint8Array; name: string; mime: string };
    text?: string;
    signal?: AbortSignal;
  }): Promise<void> {
    this.ensurePaired();
    const form = new FormData();
    form.set("sessionId", options.sessionId ?? "");
    form.set("text", options.text ?? "");
    const image = new Blob([options.image.bytes as unknown as BlobPart], { type: options.image.mime });
    form.set("image", image, options.image.name);
    if (options.audio !== undefined) {
      const audio = new Blob([options.audio.bytes as unknown as BlobPart], { type: options.audio.mime });
      form.set("audio", audio, options.audio.name);
    }
    const total = options.image.bytes.length + (options.audio?.bytes.length ?? 0);
    const response = await this.request("POST", "/compose", {
      form,
      timeoutMs: this.uploadTimeoutFor(total),
      signal: options.signal,
    });
    if (response.status !== 202) await this.fail(response);
  }

  upload(options: {
    name: string;
    bytes: Uint8Array;
    mime: string;
    caption?: string;
    voiceUploadId?: string;
    deliveryId?: string;
    replyTo?: number | null;
    todo?: TodoSummary | null;
    sessionId?: string;
    onProgress?: (progress: number) => void;
    signal?: AbortSignal;
  }): Promise<void> {
    this.ensurePaired();
    const url = this.uri("/upload", {
      name: options.name,
      caption: options.caption || undefined,
      uploadId: options.voiceUploadId,
      deliveryId: options.deliveryId,
      replyTo: options.replyTo || undefined,
      sessionId: options.sessionId,
      todo: options.todo
        ? JSON.stringify({
            id: options.todo.id,
            title: options.todo.title,
            ...(options.todo.due ? { due: options.todo.due } : {}),
          })
        : undefined,
    });
    const limit = this.uploadTimeoutFor(options.bytes.length);

    if (typeof XMLHttpRequest === "undefined") {
      return this.uploadWithFetch(url, options, limit);
    }

    return new Promise<void>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", url);
      xhr.setRequestHeader("authorization", `Bearer ${this.token}`);
      xhr.setRequestHeader("content-type", options.mime);
      xhr.timeout = limit;
      let settled = false;
      const abort = () => {
        if (settled) return;
        settled = true;
        xhr.abort();
        reject(new UploadCancelled());
      };
      if (options.signal?.aborted) {
        reject(new UploadCancelled());
        return;
      }
      options.signal?.addEventListener("abort", abort, { once: true });
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable && event.total > 0) {
          options.onProgress?.(event.loaded / event.total);
        }
      };
      xhr.onload = () => {
        if (settled) return;
        settled = true;
        options.signal?.removeEventListener("abort", abort);
        if (xhr.status === 202) {
          options.onProgress?.(1);
          resolve();
          return;
        }
        let message = `error ${xhr.status}`;
        try {
          const body = JSON.parse(xhr.responseText) as { error?: unknown };
          if (typeof body.error === "string") message = body.error;
        } catch {
          // Keep status text.
        }
        if (xhr.status === 401) this.trip();
        reject(new ApiError(xhr.status, apiErrorText(xhr.status, message)));
      };
      xhr.onerror = () => {
        if (settled) return;
        settled = true;
        options.signal?.removeEventListener("abort", abort);
        reject(new Error(translateNow("error.networkUpload")));
      };
      xhr.ontimeout = () => {
        if (settled) return;
        settled = true;
        options.signal?.removeEventListener("abort", abort);
        reject(new TimeoutError(translateNow("error.uploadTimeout")));
      };
      xhr.onabort = () => {
        if (settled) return;
        settled = true;
        options.signal?.removeEventListener("abort", abort);
        reject(new UploadCancelled());
      };
      xhr.send(options.bytes as unknown as XMLHttpRequestBodyInit);
    });
  }

  private async uploadWithFetch(
    url: string,
    options: { bytes: Uint8Array; mime: string; onProgress?: (progress: number) => void; signal?: AbortSignal },
    limit: number,
  ): Promise<void> {
    const response = await this.request("POST", url.replace(this.baseUrl, ""), {
      bytes: options.bytes,
      headers: { "content-type": options.mime },
      timeoutMs: limit,
      signal: options.signal,
    });
    if (response.status !== 202) await this.fail(response);
    options.onProgress?.(1);
  }

  mediaUri(path: string): string {
    return this.uri("/media", { path });
  }

  async issueTicket(scope: "view-media" | "call-live" | "browser-live"): Promise<string> {
    const response = await this.request("POST", "/ticket", { json: { scope } });
    if (response.status === 401) await this.fail(response);
    if (!response.ok) throw new Error(translateNow("error.mediaTicket"));
    const body = (await response.json()) as { ticket?: unknown };
    return typeof body.ticket === "string" ? body.ticket : "";
  }

  viewMediaUri(path: string, ticket: string): string {
    return this.uri("/view/media", { path, ticket });
  }

  async media(path: string, options: { signal?: AbortSignal } = {}): Promise<Uint8Array> {
    const key = `${this.scope}|${path}`;
    const cached = this.mediaCache.get(key);
    if (cached) return cached;
    const response = await this.request("GET", "/media", {
      query: { path },
      headers: this.authHeaders(),
      timeoutMs: this.timeouts.download,
      signal: options.signal,
    });
    if (!response.ok) await this.fail(response);
    const bytes = new Uint8Array(await response.arrayBuffer());
    this.mediaCache.set(key, bytes);
    return bytes;
  }

  keepMedia(path: string, bytes: Uint8Array): void {
    if (!path || bytes.length === 0) return;
    this.mediaCache.set(`${this.scope}|${path}`, bytes);
  }
}
