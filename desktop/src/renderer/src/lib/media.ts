import { useEffect, useState } from "react";
import { getBridge } from "./bridge";
import { apiFor } from "../session/manager";

const urlCache = new Map<string, string>();
const pending = new Map<string, Promise<string>>();

export async function loadMediaObjectUrl(
  instanceId: string,
  path: string,
  scope?: string,
  mime?: string,
): Promise<string> {
  const key = `${scope ?? instanceId}|${path}`;
  const cached = urlCache.get(key);
  if (cached) return cached;
  const inflight = pending.get(key);
  if (inflight) return inflight;
  const request = apiFor(instanceId)
    .then((api) => api.media(path))
    .then((bytes) => {
      const blob = new Blob([bytes as unknown as BlobPart], mime ? { type: mime } : undefined);
      const url = URL.createObjectURL(blob);
      urlCache.set(key, url);
      pending.delete(key);
      return url;
    })
    .catch((error) => {
      pending.delete(key);
      throw error;
    });
  pending.set(key, request);
  return request;
}


export function useMediaUrl(
  instanceId: string,
  path: string | null | undefined,
  mime?: string,
): { url: string | null; loading: boolean; error: boolean } {
  const [state, setState] = useState<{ url: string | null; loading: boolean; error: boolean }>({
    url: null,
    loading: Boolean(path),
    error: false,
  });
  useEffect(() => {
    let cancelled = false;
    if (!path) {
      setState({ url: null, loading: false, error: false });
      return;
    }
    const key = `${instanceId}|${path}`;
    const cached = urlCache.get(key);
    if (cached) {
      setState({ url: cached, loading: false, error: false });
      return;
    }
    setState({ url: null, loading: true, error: false });
    loadMediaObjectUrl(instanceId, path, undefined, mime)
      .then((url) => {
        if (!cancelled) setState({ url, loading: false, error: false });
      })
      .catch(() => {
        if (!cancelled) setState({ url: null, loading: false, error: true });
      });
    return () => {
      cancelled = true;
    };
  }, [instanceId, path, mime]);
  return state;
}

export async function openExternal(url: string): Promise<void> {
  const kou = getBridge();
  if (kou) {
    await kou.app.openExternal(url);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Clipboard unavailable.
  }
}
