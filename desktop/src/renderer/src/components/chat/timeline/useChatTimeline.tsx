import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ForwardedRef,
} from "react";
import { useI18n } from "../../../i18n";
import { pendingActionKinds } from "../../../lib/attention";
import { isSessionRunning, loadEarlier } from "../../../session/manager";
import { useAppStore } from "../../../store/app";
import { useSessionsStore } from "../../../store/sessions";
import { chatKey } from "../../../store/chat";
import { useEmblem } from "../../SessionEmblem";
import { buildTimelineRows, firstNewKey, openApprovals } from "../helpers";
import { groupFailureRows, groupToolRows } from "./rows";
import type { ChatTimelineHandle, ChatTimelineProps } from "./types";
import { useLeavingError } from "./useLeavingError";

export function useChatTimeline(props: ChatTimelineProps, ref: ForwardedRef<ChatTimelineHandle>) {
  const { activeId, sessionId, chat, searchQuery, activeMatchKey } = props;
  const { t, locale } = useI18n();
  const activeKey = chatKey(activeId, sessionId);
  const emblem = useEmblem(activeKey);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const initializedRef = useRef<string | null>(null);
  const prevCountRef = useRef(0);
  const prevLastKeyRef = useRef<string | null>(null);
  const nearBottomRef = useRef(true);
  const settlingRef = useRef(false);
  const pendingPrependRef = useRef<{ height: number; top: number } | null>(null);
  const [away, setAway] = useState(false);
  const [showNew, setShowNew] = useState(false);
  /** Where what the person had not seen begins, until they write, leave or more arrives while away. */
  const [newKey, setNewKey] = useState<string | null>(null);
  const arrived = useSessionsStore((state) => state.arrived[activeKey] ?? 0);
  const [highlightKey, setHighlightKey] = useState<string | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const isEmpty = chat.items.length === 0 && chat.approvals.length === 0;
  const neverLoaded = chat.status === "offline" && chat.epoch === null;
  const loadingEmpty = isEmpty && (chat.status === "loading" || chat.status === "idle" || neverLoaded);

  useEffect(
    () => () => {
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    },
    [],
  );

  const jumpTo = useCallback((key: string) => {
    const container = scrollRef.current;
    if (!container) return;
    const targets = Array.from(container.querySelectorAll<HTMLElement>("[data-item-key]"));
    const target = targets.find((element) => element.dataset.itemKey === key);
    if (!target) return;
    const containerRect = container.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const top = Math.max(
      0,
      targetRect.top -
        containerRect.top +
        container.scrollTop -
        container.clientHeight / 2 +
        targetRect.height / 2,
    );
    const reduced =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!reduced && typeof container.scrollTo === "function") {
      try {
        container.scrollTo({ top, behavior: "smooth" });
      } catch {
        container.scrollTop = top;
      }
    } else {
      container.scrollTop = top;
    }
    setHighlightKey(key);
    if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightKey(null);
      highlightTimerRef.current = null;
    }, 1400);
  }, []);

  const scrollToBottom = useCallback((smooth = false) => {
    const element = scrollRef.current;
    if (!element) return;
    nearBottomRef.current = true;
    setShowNew(false);
    const reduced =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (smooth && !reduced && typeof element.scrollTo === "function") {
      try {
        element.scrollTo({ top: element.scrollHeight, behavior: "smooth" });
        return;
      } catch {
        // Fall back to an instant jump.
      }
    }
    element.scrollTop = element.scrollHeight;
  }, []);

  useLayoutEffect(() => {
    const timeline = scrollRef.current;
    if (!timeline || typeof ResizeObserver === "undefined") return;
    const composer = timeline.parentElement?.querySelector(".composer-wrap");
    const content = timeline.firstElementChild;
    const observer = new ResizeObserver(() => {
      if (composer) {
        timeline.parentElement?.style.setProperty("--composer-height", `${composer.clientHeight}px`);
      }
      if (nearBottomRef.current) timeline.scrollTop = timeline.scrollHeight;
    });
    observer.observe(timeline);
    if (composer) observer.observe(composer);
    if (content) observer.observe(content);
    return () => observer.disconnect();
  }, [loadingEmpty]);

  useImperativeHandle(ref, () => ({ scrollToBottom: () => scrollToBottom(true) }), [scrollToBottom]);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    const count = chat.items.length;
    const lastKey = count > 0 ? (chat.items[count - 1]?.key ?? null) : null;
    if (initializedRef.current !== activeKey) {
      initializedRef.current = activeKey;
      pendingPrependRef.current = null;
      nearBottomRef.current = true;
      settlingRef.current = true;
      prevCountRef.current = count;
      prevLastKeyRef.current = lastKey;
      setShowNew(false);
      setNewKey(null);
      setAway(false);
      if (element) element.scrollTop = count > 0 ? element.scrollHeight : 0;
      return;
    }
    const prevCount = prevCountRef.current;
    const prevLast = prevLastKeyRef.current;
    prevCountRef.current = count;
    prevLastKeyRef.current = lastKey;
    if (!lastKey || lastKey === prevLast) return;
    if (nearBottomRef.current) scrollToBottom(false);
    else if (count > prevCount) {
      setShowNew(true);
      if (!showNew) setNewKey(firstNewKey(chat.items, 1));
    }
  }, [chat.items, activeKey, scrollToBottom, showNew]);

  useLayoutEffect(() => {
    if (arrived === 0 || chat.status !== "ready") return;
    useSessionsStore.getState().clearArrived(activeKey);
    setNewKey(firstNewKey(chat.items, arrived));
  }, [arrived, activeKey, chat.status, chat.items]);

  useEffect(() => {
    if (typeof requestAnimationFrame !== "function") {
      if (nearBottomRef.current) scrollToBottom(false);
      settlingRef.current = false;
      return;
    }
    const frame = requestAnimationFrame(() => {
      if (nearBottomRef.current) scrollToBottom(false);
      settlingRef.current = false;
    });
    return () => cancelAnimationFrame(frame);
  }, [activeKey, scrollToBottom]);

  useLayoutEffect(() => {
    if (chat.loadingEarlier) return;
    const pending = pendingPrependRef.current;
    if (!pending) return;
    pendingPrependRef.current = null;
    const element = scrollRef.current;
    if (!element) return;
    const delta = element.scrollHeight - pending.height;
    if (delta > 0) element.scrollTop = pending.top + delta;
  }, [chat.loadingEarlier, chat.items]);

  useEffect(() => {
    if (!activeMatchKey) return;
    const container = scrollRef.current;
    if (!container) return;
    const targets = Array.from(container.querySelectorAll<HTMLElement>("[data-item-key]"));
    const target = targets.find((element) => element.dataset.itemKey === activeMatchKey);
    if (!target) return;
    const containerRect = container.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const top =
      targetRect.top -
      containerRect.top +
      container.scrollTop -
      container.clientHeight / 2 +
      targetRect.height / 2;
    container.scrollTop = Math.max(0, top);
  }, [activeMatchKey, chat.items]);

  const beginLoadEarlier = () => {
    if (!isSessionRunning(activeId)) return;
    if (chat.loadingEarlier || chat.before === null) return;
    if (pendingPrependRef.current) return;
    const element = scrollRef.current;
    if (!element) return;
    pendingPrependRef.current = { height: element.scrollHeight, top: element.scrollTop };
    loadEarlier(activeId, sessionId);
  };

  const handleScroll = () => {
    const element = scrollRef.current;
    if (!element) return;
    if (settlingRef.current) return;
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    const near = distance <= 80;
    nearBottomRef.current = near;
    setAway(distance > 180);
    if (near && showNew) setShowNew(false);
    if (element.scrollTop < 120 && chat.before !== null && !chat.loadingEarlier) {
      beginLoadEarlier();
    }
  };

  const hasQuery = searchQuery.trim().length > 0;
  const { shown, leavingKey } = useLeavingError(chat.items, activeKey);
  const rows = useMemo(() => {
    const seen = shown.findIndex((item) => item.key === newKey);
    const answered = shown.slice(seen + 1).some((item) => item.kind === "user");
    const grouped = groupToolRows(buildTimelineRows(shown, answered ? null : newKey, openApprovals(chat)));
    // A search has to reach each failure on its own.
    return hasQuery ? grouped : groupFailureRows(grouped);
  }, [shown, hasQuery, newKey, chat]);
  const itemByKey = useMemo(
    () => new Map(chat.items.map((item) => [item.key, item])),
    [chat.items],
  );
  const waitingForPerson = pendingActionKinds(chat).length > 0;

  const linkAgain = () => {
    const { goToOnboarding, instances } = useAppStore.getState();
    const instance = instances.find((item) => item.id === activeId);
    if (instance?.mode === "local") goToOnboarding("local");
    else goToOnboarding("remote", instance?.baseUrl);
  };

  const banner =
    chat.status === "offline" || chat.status === "unpaired" ? (
      <div className="chat-banner" role="status">
        <span>{chat.status === "unpaired" ? t("error.401") : t("chat.reconnecting")}</span>
        {chat.status === "unpaired" && (
          <button type="button" className="btn btn-ghost btn-sm" onClick={linkAgain}>
            {t("sidebar.contextReconnect")}
          </button>
        )}
      </div>
    ) : null;

  return {
    t,
    locale,
    emblem,
    scrollRef,
    away,
    showNew,
    highlightKey,
    leavingKey,
    jumpTo,
    beginLoadEarlier,
    handleScroll,
    rows,
    itemByKey,
    isEmpty,
    waitingForPerson,
    loadingEmpty,
    hasQuery,
    banner,
    scrollToBottom,
  };
}
