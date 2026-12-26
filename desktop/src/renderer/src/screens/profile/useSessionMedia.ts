import { useCallback, useEffect, useRef, useState } from "react";
import type { PushAttachment } from "../../api/models";
import { mediaKind, messageDisplayText } from "../../components/chat/helpers";
import { apiFor } from "../../session/manager";
import { historyItem } from "../../store/chat/history";

export type MediaTab = "photos" | "files" | "audios" | "links";

export interface MediaEntry {
  key: string;
  tab: MediaTab;
  at: number;
  mine: boolean;
  attachment?: PushAttachment;
  url?: string;
}

const PAGE_SIZE = 300;
/** Pages read in one go; older ones are read when asked for. */
const PAGES_AT_ONCE = 4;
const LINK = /https?:\/\/[^\s<>"'`)\]]+/g;

function tabOf(attachment: PushAttachment): MediaTab {
  const kind = mediaKind(attachment.mime, attachment.name);
  if (kind === "image") return "photos";
  return kind === "audio" ? "audios" : "files";
}

/** What was shared in a session, newest first, read from its history. */
export function useSessionMedia(instanceId: string, sessionId: string, offline: boolean) {
  const [entries, setEntries] = useState<MediaEntry[]>([]);
  const [hasMore, setHasMore] = useState(true);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const position = useRef<{ before?: number; epoch?: string }>({});
  const abort = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    const controller = new AbortController();
    abort.current?.abort();
    abort.current = controller;
    setLoading(true);
    setFailed(false);
    try {
      const api = await apiFor(instanceId);
      for (let count = 0; count < PAGES_AT_ONCE; count += 1) {
        const page = await api.history({ ...position.current, limit: PAGE_SIZE, sessionId, signal: controller.signal });
        if (controller.signal.aborted) return;
        const found: MediaEntry[] = [];
        for (const message of page.messages) {
          const item = historyItem(message);
          if (item?.kind !== "user" && item?.kind !== "assistant") continue;
          const base = { at: item.at, mine: item.kind === "user" };
          for (const attachment of item.attachments) {
            found.push({ ...base, key: `${item.key}:${attachment.path}`, tab: tabOf(attachment), attachment });
          }
          for (const [link] of messageDisplayText(item.text).matchAll(LINK)) {
            const url = link.replace(/[.,;:!?*_]+$/, "");
            if (URL.canParse(url)) found.push({ ...base, key: url, tab: "links", url });
          }
        }
        position.current = { before: page.before ?? undefined, epoch: page.epoch ?? undefined };
        setEntries((current) => {
          const seen = new Set(current.map((entry) => entry.key));
          return [...current, ...found.reverse().filter((entry) => !seen.has(entry.key) && seen.add(entry.key))];
        });
        if (page.before === null) {
          setHasMore(false);
          break;
        }
      }
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      if (abort.current === controller) setLoading(false);
    }
  }, [instanceId, sessionId]);

  useEffect(() => {
    if (offline) return;
    position.current = {};
    setEntries([]);
    setHasMore(true);
    void load();
    return () => abort.current?.abort();
  }, [load, offline]);

  return { entries, hasMore, loading, failed, load };
}
