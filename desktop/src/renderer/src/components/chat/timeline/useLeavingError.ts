import { useEffect, useMemo, useState } from "react";
import type { ErrorItem, TimelineItem } from "../../../store/chat";
import { currentItems } from "../helpers";

const LEAVE_MS = 180;

/** The timeline without the errors already left behind; the last one stays a moment more, to fade in its place. */
export function useLeavingError(items: TimelineItem[], chat: string): { shown: TimelineItem[]; leavingKey: string | null } {
  const current = useMemo(() => currentItems(items), [items]);
  const error = current.findLast((item): item is ErrorItem => item.kind === "error") ?? null;
  const [previous, setPrevious] = useState({ chat, error });
  const [leaving, setLeaving] = useState<ErrorItem | null>(null);

  if (previous.chat !== chat || previous.error?.key !== error?.key) {
    setPrevious({ chat, error });
    setLeaving(previous.chat === chat && error === null ? previous.error : null);
  }

  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(() => setLeaving(null), LEAVE_MS);
    return () => clearTimeout(timer);
  }, [leaving]);

  const shown = useMemo(() => {
    if (!leaving) return current;
    const before = current.findLastIndex((item) => item.id > 0 && item.id < leaving.id);
    return current.toSpliced(before + 1, 0, leaving);
  }, [current, leaving]);

  return { shown, leavingKey: leaving?.key ?? null };
}
