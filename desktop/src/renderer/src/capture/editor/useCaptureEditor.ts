import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  captureFileName,
  regionFromPoints,
  regionToCss,
  type CaptureRegion,
} from "../../../../shared/capture";
import type { CaptureShot, CaptureTarget } from "../../../../shared/types";
import { ApiError } from "../../api/client";
import { useI18n } from "../../i18n";
import { getBridge } from "../../lib/bridge";
import type { RecordingResult } from "../../lib/voice";
import { bindCaptureShortcuts } from "./keyboard";
import { apiForTarget, loadImage, useViewportSize } from "./helpers";
import { exportCapture } from "../rasterize";
import {
  emptyHistory,
  historyShapes,
  pushHistory,
  type CapturePoint,
  type CaptureShape,
  type CaptureTool,
  type HistoryState,
} from "../shapes";

const TOOLBAR_MAX_WIDTH = 1120;
const DOCK_WIDTH = 580;
const DOCK_HEIGHT = 124;
const DOCK_GAP = 12;
const TOOLBAR_OFFSET = 72;

export function useCaptureEditor() {
  const { t } = useI18n();
  const viewport = useViewportSize();
  const [shot, setShot] = useState<CaptureShot | null>(null);
  const [image, setImage] = useState<HTMLImageElement | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [phase, setPhase] = useState<"select" | "edit">("select");
  const [region, setRegion] = useState<CaptureRegion | null>(null);
  const [dragRegion, setDragRegion] = useState<CaptureRegion | null>(null);
  const [history, setHistory] = useState<HistoryState>(() => emptyHistory());
  const [tool, setTool] = useState<CaptureTool>("pen");
  const [color, setColor] = useState(() =>
    getComputedStyle(document.documentElement).getPropertyValue("--capture-ink").trim(),
  );
  const [hidden, setHidden] = useState(false);
  const [drawing, setDrawing] = useState(false);
  const [reselecting, setReselecting] = useState(false);
  const [delivered, setDelivered] = useState(false);
  const [thickness, setThickness] = useState(4);
  const [opacity, setOpacity] = useState(1);
  const [target, setTarget] = useState<CaptureTarget | null>(null);
  const [message, setMessage] = useState("");
  const [audio, setAudio] = useState<RecordingResult | null>(null);
  const [voiceRecording, setVoiceRecording] = useState(false);
  const [sending, setSending] = useState(false);
  const [retaking, setRetaking] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const imageUrlRef = useRef<string | null>(null);
  const dragFromRef = useRef<CapturePoint | null>(null);
  const draggingRef = useRef(false);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;

  const busy = sending || retaking || delivered;
  const shapes = historyShapes(history);
  const canUndo = history.index > 0;
  const canRedo = history.index < history.entries.length - 1;

  const applyShot = useCallback(async (next: CaptureShot) => {
    const loaded = await loadImage(next.bytes, next.mime);
    if (imageUrlRef.current) URL.revokeObjectURL(imageUrlRef.current);
    imageUrlRef.current = loaded.url;
    setShot(next);
    setImage(loaded.image);
    setLoadError(false);
    setHistory(emptyHistory());
    setPhase("select");
    setRegion(null);
    setDragRegion(null);
    draggingRef.current = false;
    dragFromRef.current = null;
  }, []);

  useEffect(() => {
    const kou = getBridge();
    if (!kou) {
      setLoadError(true);
      return;
    }
    let cancelled = false;
    void kou.capture
      .current()
      .then((current) => {
        if (cancelled) return;
        if (!current) {
          setLoadError(true);
          return;
        }
        return applyShot(current);
      })
      .catch(() => {
        if (!cancelled) setLoadError(true);
      });
    return () => {
      cancelled = true;
      if (imageUrlRef.current) {
        URL.revokeObjectURL(imageUrlRef.current);
        imageUrlRef.current = null;
      }
    };
  }, [applyShot]);

  const retake = useCallback(async () => {
    const kou = getBridge();
    if (!kou || retaking || sending) return;
    setRetaking(true);
    setSendError(null);
    try {
      const next = await kou.capture.retake();
      await applyShot(next);
    } catch {
      setSendError(t("capture.loadFailed"));
    } finally {
      setRetaking(false);
    }
  }, [applyShot, retaking, sending, t]);

  const enterEdit = useCallback((next: CaptureRegion) => {
    setRegion(next);
    setDragRegion(null);
    setPhase("edit");
    setDrawing(false);
    setHidden(false);
    setHistory(emptyHistory());
    setSendError(null);
  }, []);

  const reselect = useCallback(() => {
    if (busy) return;
    setReselecting(true);
    setPhase("select");
    setRegion(null);
    setDragRegion(null);
    setHistory(emptyHistory());
    setSendError(null);
  }, [busy]);

  const selectFullScreen = useCallback(() => {
    if (!image || phaseRef.current !== "select" || busy) return;
    enterEdit({ x: 0, y: 0, width: image.naturalWidth, height: image.naturalHeight });
  }, [busy, enterEdit, image]);

  const clientToImage = useCallback(
    (clientX: number, clientY: number): CapturePoint => {
      if (!image) return { x: 0, y: 0 };
      return {
        x: Math.max(0, Math.min(image.naturalWidth, (clientX / viewport.width) * image.naturalWidth)),
        y: Math.max(0, Math.min(image.naturalHeight, (clientY / viewport.height) * image.naturalHeight)),
      };
    },
    [image, viewport],
  );

  const snapRegion = useCallback(
    (raw: CaptureRegion): CaptureRegion => {
      if (!image) return raw;
      const x = Math.max(0, Math.min(image.naturalWidth - 1, Math.round(raw.x)));
      const y = Math.max(0, Math.min(image.naturalHeight - 1, Math.round(raw.y)));
      return {
        x,
        y,
        width: Math.max(1, Math.min(image.naturalWidth - x, Math.round(raw.width))),
        height: Math.max(1, Math.min(image.naturalHeight - y, Math.round(raw.height))),
      };
    },
    [image],
  );

  const handleSelectPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (phase !== "select" || !image || busy) return;
    if (event.button !== 0) return;
    event.preventDefault();
    const point = clientToImage(event.clientX, event.clientY);
    dragFromRef.current = point;
    draggingRef.current = true;
    setDragRegion({ x: point.x, y: point.y, width: 0, height: 0 });
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is unavailable in some environments.
    }
  };

  const handleSelectPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current || !image || !dragFromRef.current) return;
    const point = clientToImage(event.clientX, event.clientY);
    setDragRegion(
      regionFromPoints(dragFromRef.current, point, image.naturalWidth, image.naturalHeight),
    );
  };

  const finishSelectDrag = (event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    if (!draggingRef.current) return;
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // Ignore if capture was not set.
    }
    const from = dragFromRef.current;
    draggingRef.current = false;
    dragFromRef.current = null;
    if (!image || !from) {
      setDragRegion(null);
      return;
    }
    if (cancelled) {
      setDragRegion(null);
      return;
    }
    const to = clientToImage(event.clientX, event.clientY);
    const dragged = snapRegion(
      regionFromPoints(from, to, image.naturalWidth, image.naturalHeight),
    );
    const css = regionToCss(
      dragged,
      image.naturalWidth,
      image.naturalHeight,
      viewport.width,
      viewport.height,
    );
    if (css.width < 6 || css.height < 6) {
      enterEdit({ x: 0, y: 0, width: image.naturalWidth, height: image.naturalHeight });
      return;
    }
    enterEdit(dragged);
  };

  const commitShape = useCallback((shape: CaptureShape) => {
    setHistory((current) => pushHistory(current, [...historyShapes(current), shape]));
  }, []);

  const clearShapes = useCallback(() => {
    setHistory((current) => {
      if (historyShapes(current).length === 0) return current;
      return pushHistory(current, []);
    });
  }, []);

  const send = useCallback(async () => {
    if (busy || voiceRecording) return;
    setHidden(false);
    const kou = getBridge();
    if (!kou || !image || !shot || !region) return;
    if (!target) {
      setSendError(t("capture.sendNoTarget"));
      return;
    }
    setSending(true);
    setSendError(null);
    try {
      const exported = await exportCapture(image, shapes, shot, region);
      const api = await apiForTarget(target.instanceId);
      if (!api) throw new Error(t("capture.targetEmpty"));
      await api.compose({
        sessionId: target.sessionId,
        image: { bytes: exported.bytes, name: captureFileName(), mime: exported.mime },
        audio: audio
          ? { bytes: audio.bytes, name: "voice-note.wav", mime: audio.mime }
          : undefined,
        text: message,
      });
      setDelivered(true);
      await kou.capture.rememberTarget(target).catch(() => undefined);
      await kou.capture.openSession(target);
      await kou.capture.close();
    } catch (error) {
      const detail =
        error instanceof ApiError
          ? error.message
          : error instanceof Error
            ? error.message
            : t("common.error");
      setSendError(t("capture.sendFailed", { error: detail }));
    } finally {
      setSending(false);
    }
  }, [audio, busy, image, message, region, shapes, shot, t, target, voiceRecording]);

  const sendRef = useRef(send);
  sendRef.current = send;
  const selectFullScreenRef = useRef(selectFullScreen);
  selectFullScreenRef.current = selectFullScreen;

  useEffect(
    () =>
      bindCaptureShortcuts({
        busy,
        voiceRecording,
        phaseRef,
        sendRef,
        selectFullScreenRef,
        setHidden,
        setHistory,
      }),
    [busy, voiceRecording],
  );

  const regionCss = useMemo(
    () =>
      region && image
        ? regionToCss(
            region,
            image.naturalWidth,
            image.naturalHeight,
            viewport.width,
            viewport.height,
          )
        : null,
    [image, region, viewport],
  );
  const dragCss = useMemo(
    () =>
      dragRegion && image
        ? regionToCss(
            dragRegion,
            image.naturalWidth,
            image.naturalHeight,
            viewport.width,
            viewport.height,
          )
        : null,
    [dragRegion, image, viewport],
  );

  let toolbarStyle: CSSProperties | null = null;
  let dockStyle: CSSProperties | undefined;
  if (regionCss) {
    const dock = Math.min(DOCK_WIDTH, viewport.width - DOCK_GAP * 2);
    dockStyle = {
      width: dock,
      left: Math.max(DOCK_GAP, Math.min(regionCss.left + regionCss.width / 2 - dock / 2, viewport.width - dock - DOCK_GAP)),
      bottom: Math.max(DOCK_GAP, viewport.height - regionCss.top - regionCss.height - DOCK_GAP - DOCK_HEIGHT),
    };
    const width = Math.max(240, Math.min(TOOLBAR_MAX_WIDTH, viewport.width - 24));
    const center = regionCss.left + regionCss.width / 2;
    const left = Math.max(12, Math.min(center - width / 2, viewport.width - width - 12));
    const offset = viewport.width < 720 ? 144 : viewport.width < 1100 ? 112 : TOOLBAR_OFFSET;
    const top = Math.max(12, Math.min(regionCss.top - offset, viewport.height - offset - 190));
    toolbarStyle = { left, top, width };
  }

  const editing = phase === "edit" && region !== null && regionCss !== null;

  return {
    t,
    audio,
    busy,
    canRedo,
    canUndo,
    clearShapes,
    color,
    commitShape,
    delivered,
    dockStyle,
    dragCss,
    dragRegion,
    drawing,
    editing,
    finishSelectDrag,
    handleSelectPointerDown,
    handleSelectPointerMove,
    hidden,
    image,
    loadError,
    message,
    opacity,
    region,
    regionCss,
    reselect,
    reselecting,
    retake,
    retaking,
    selectFullScreen,
    send,
    sendError,
    sending,
    setAudio,
    setColor,
    setDrawing,
    setHidden,
    setHistory,
    setMessage,
    setOpacity,
    setSendError,
    setTarget,
    setThickness,
    setTool,
    setVoiceRecording,
    shapes,
    target,
    thickness,
    tool,
    toolbarStyle,
    viewport,
    voiceRecording,
  };
}
