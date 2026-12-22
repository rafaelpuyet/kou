import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type { HandoffCloseStatus } from "../../api/models";
import { useI18n } from "../../i18n";
import {
  handoffKeyMessage,
  handoffMouseButton,
  mapHandoffPoint,
  wheelDelta,
  type HandoffSize,
} from "../../lib/handoff";
import { apiFor, markHandoffDone } from "../../session/manager";
import { chatKey, useChatStore } from "../../store/chat";
import { useHandoffStore, type HandoffTarget } from "../../store/handoff";

type ViewerStatus = "connecting" | "live" | "done" | "error";

function parseCloseStatus(raw: unknown): HandoffCloseStatus {
  return raw === "confirmed" || raw === "cancelled" ? raw : "expired";
}

export function useHandoffSession(target: HandoffTarget) {
  const { t } = useI18n();
  const close = useHandoffStore((state) => state.close);
  const [status, setStatus] = useState<ViewerStatus>("connecting");
  const [error, setError] = useState<string | null>(null);
  const [doneStatus, setDoneStatus] = useState<HandoffCloseStatus | null>(null);
  const [remote, setRemote] = useState<HandoffSize | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const wsRef = useRef<WebSocket | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const draggingRef = useRef<{
    pointerId: number;
    button: "left" | "middle" | "right";
    clickCount: number;
  } | null>(null);
  const pendingMoveRef = useRef<{
    clientX: number;
    clientY: number;
    button: "left" | "middle" | "right" | "none";
  } | null>(null);
  const moveFrameRef = useRef<number | null>(null);
  const lastClickRef = useRef<{
    time: number;
    x: number;
    y: number;
    button: "left" | "middle" | "right";
  } | null>(null);

  const itemClosed = useChatStore((state) => {
    const key = target.sessionId ? chatKey(target.instanceId, target.sessionId) : target.instanceId;
    const items = state.chats[key]?.items ?? [];
    const found = items.find(
      (item) => item.kind === "handoff" && item.handoff.id === target.handoffId,
    );
    return found && found.kind === "handoff" && found.handoff.closed
      ? (found.handoff.status ?? "expired")
      : null;
  });

  useEffect(() => {
    let cancelled = false;
    let finished = false;
    let ws: WebSocket | null = null;
    setStatus("connecting");
    setError(null);
    setDoneStatus(null);
    setRemote(null);
    setConfirming(false);
    draggingRef.current = null;
    if (imgRef.current) imgRef.current.removeAttribute("src");

    void apiFor(target.instanceId)
      .then(async (api) => {
        if (cancelled) return;
        try {
          const ticket = await api.issueTicket("browser-live");
          if (cancelled) return;
          ws = new WebSocket(api.browserLiveUrl(target.handoffId, ticket));
        } catch {
          setStatus("error");
          setError(t("handoff.error"));
          return;
        }
        wsRef.current = ws;
        ws.onmessage = (message) => {
          if (cancelled || typeof message.data !== "string") return;
          let raw: unknown;
          try {
            raw = JSON.parse(message.data);
          } catch {
            return;
          }
          const data = raw as {
            type?: unknown;
            width?: unknown;
            height?: unknown;
            data?: unknown;
            status?: unknown;
            message?: unknown;
          };
          if (data.type === "ready") {
            const width = typeof data.width === "number" && data.width > 0 ? data.width : 1280;
            const height = typeof data.height === "number" && data.height > 0 ? data.height : 720;
            setRemote({ width, height });
            setStatus("live");
          } else if (data.type === "frame") {
            if (typeof data.data === "string" && imgRef.current) {
              imgRef.current.src = `data:image/jpeg;base64,${data.data}`;
            }
          } else if (data.type === "done") {
            finished = true;
            const next = parseCloseStatus(data.status);
            setDoneStatus(next);
            setStatus("done");
            setConfirming(false);
            markHandoffDone(target.instanceId, target.sessionId, target.handoffId, next);
          } else if (data.type === "error") {
            setStatus("error");
            setError(typeof data.message === "string" ? data.message : t("handoff.error"));
          }
        };
        ws.onclose = () => {
          if (cancelled || finished) return;
          setStatus((current) => (current === "done" ? current : "error"));
          setError((current) => current ?? t("handoff.error"));
        };
      })
      .catch(() => {
        if (cancelled) return;
        setStatus("error");
        setError(t("handoff.error"));
      });

    return () => {
      cancelled = true;
      if (ws) {
        ws.onmessage = null;
        ws.onclose = null;
        ws.onerror = null;
        try {
          ws.close();
        } catch {
          // already closed
        }
      }
      wsRef.current = null;
    };
  }, [target.instanceId, target.handoffId, attempt, t]);

  useEffect(() => {
    if (status === "live") stageRef.current?.focus();
  }, [status]);

  useEffect(() => {
    if (!itemClosed) return;
    setStatus((current) => (current === "done" ? current : "done"));
    setDoneStatus((current) => current ?? itemClosed);
    setConfirming(false);
  }, [itemClosed]);

  useEffect(() => {
    if (status !== "done" || doneStatus !== "confirmed") return;
    const timer = setTimeout(() => close(), 900);
    return () => clearTimeout(timer);
  }, [status, doneStatus, close]);

  useEffect(
    () => () => {
      if (moveFrameRef.current !== null) cancelAnimationFrame(moveFrameRef.current);
    },
    [],
  );

  const send = useCallback((payload: unknown): boolean => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(payload));
    return true;
  }, []);

  const pointOf = useCallback(
    (clientX: number, clientY: number) => {
      const stage = stageRef.current;
      if (!stage || !remote) return null;
      const rect = stage.getBoundingClientRect();
      return mapHandoffPoint(
        { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
        remote,
        clientX,
        clientY,
      );
    },
    [remote],
  );

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || status !== "live" || !remote) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const point = pointOf(event.clientX, event.clientY);
      if (!point) return;
      send({
        type: "wheel",
        x: point.x,
        y: point.y,
        deltaX: wheelDelta(event.deltaX, event.deltaMode),
        deltaY: wheelDelta(event.deltaY, event.deltaMode),
      });
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [status, remote, send, pointOf]);

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (status !== "live" || !remote) return;
    if (event.button !== 0 && event.button !== 1 && event.button !== 2) return;
    event.preventDefault();
    stageRef.current?.focus();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // capture is best-effort
    }
    const button = handoffMouseButton(event.button);
    const point = pointOf(event.clientX, event.clientY);
    if (!point) return;
    const now = performance.now();
    const last = lastClickRef.current;
    const clickCount =
      last &&
      last.button === button &&
      now - last.time < 500 &&
      Math.abs(last.x - point.x) < 4 &&
      Math.abs(last.y - point.y) < 4
        ? 2
        : 1;
    lastClickRef.current = { time: now, x: point.x, y: point.y, button };
    draggingRef.current = { pointerId: event.pointerId, button, clickCount };
    send({ type: "mouse", action: "down", x: point.x, y: point.y, button, clickCount });
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (status !== "live" || !remote) return;
    const dragging = draggingRef.current;
    if (dragging && dragging.pointerId !== event.pointerId) return;
    pendingMoveRef.current = {
      clientX: event.clientX,
      clientY: event.clientY,
      button: dragging ? dragging.button : "none",
    };
    if (moveFrameRef.current !== null) return;
    moveFrameRef.current = requestAnimationFrame(() => {
      moveFrameRef.current = null;
      const next = pendingMoveRef.current;
      pendingMoveRef.current = null;
      if (!next) return;
      const point = pointOf(next.clientX, next.clientY);
      if (point) {
        send({ type: "mouse", action: "move", x: point.x, y: point.y, button: next.button });
      }
    });
  };

  const endPointer = (event: ReactPointerEvent<HTMLDivElement>) => {
    const dragging = draggingRef.current;
    if (!dragging || dragging.pointerId !== event.pointerId) return;
    draggingRef.current = null;
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // capture is best-effort
    }
    const point = pointOf(event.clientX, event.clientY);
    if (!point) return;
    send({
      type: "mouse",
      action: "up",
      x: point.x,
      y: point.y,
      button: dragging.button,
      clickCount: dragging.clickCount,
    });
  };

  const isPasteShortcut = (event: ReactKeyboardEvent<HTMLDivElement>) =>
    (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v";

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (status !== "live" || isPasteShortcut(event)) return;
    event.preventDefault();
    send(handoffKeyMessage(event, "down"));
  };

  const onKeyUp = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (status !== "live" || isPasteShortcut(event)) return;
    event.preventDefault();
    send(handoffKeyMessage(event, "up"));
  };

  const onPaste = (event: ReactClipboardEvent<HTMLDivElement>) => {
    const text = event.clipboardData.getData("text/plain");
    if (!text) return;
    event.preventDefault();
    send({ type: "text", text });
  };

  const confirm = () => {
    if (status !== "live" || confirming) return;
    setConfirming(true);
    if (!send({ type: "confirm" })) {
      setConfirming(false);
      setStatus("error");
      setError(t("handoff.error"));
    }
  };

  const doneText =
    doneStatus === "confirmed"
      ? t("handoff.doneConfirmed")
      : doneStatus === "cancelled"
        ? t("handoff.doneCancelled")
        : t("handoff.doneExpired");

  return {
    t,
    status,
    error,
    doneStatus,
    confirming,
    close,
    setAttempt,
    stageRef,
    imgRef,
    onPointerDown,
    onPointerMove,
    endPointer,
    onKeyDown,
    onKeyUp,
    onPaste,
    confirm,
    doneText,
  };
}
