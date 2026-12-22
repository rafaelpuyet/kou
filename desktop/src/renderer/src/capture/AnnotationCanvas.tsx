import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type { CaptureRegion } from "../../../shared/capture";
import { useI18n } from "../i18n";
import {
  drawShapes,
  strokeWidthFor,
  textSizeFor,
  type CapturePoint,
  type CaptureShape,
  type CaptureTool,
} from "./shapes";

interface AnnotationCanvasProps {
  image: HTMLImageElement;
  region: CaptureRegion;
  shapes: CaptureShape[];
  tool: CaptureTool;
  color: string;
  thickness: number;
  opacity: number;
  disabled?: boolean;
  onCommit: (shape: CaptureShape) => void;
}

const EMPTY_VIEW = { width: 0, height: 0 };

export function AnnotationCanvas({
  image,
  region,
  shapes,
  tool,
  color,
  thickness,
  opacity,
  disabled = false,
  onCommit,
}: AnnotationCanvasProps) {
  const { t } = useI18n();
  const areaRef = useRef<HTMLDivElement | null>(null);
  const baseRef = useRef<HTMLCanvasElement | null>(null);
  const layerRef = useRef<HTMLCanvasElement | null>(null);
  const textInputRef = useRef<HTMLTextAreaElement | null>(null);
  const draftRef = useRef<CaptureShape | null>(null);
  const drawingRef = useRef(false);
  const cancelTextRef = useRef(false);

  const [viewport, setViewport] = useState(EMPTY_VIEW);
  const [draft, setDraft] = useState<CaptureShape | null>(null);
  const [pendingText, setPendingText] = useState<CapturePoint | null>(null);
  const [textValue, setTextValue] = useState("");

  const dpr =
    typeof window === "undefined" ? 1 : Math.max(1, Math.min(3, window.devicePixelRatio || 1));
  const pixelWidth = Math.max(1, Math.round(viewport.width * dpr));
  const pixelHeight = Math.max(1, Math.round(viewport.height * dpr));

  const updateDraft = useCallback((next: CaptureShape | null) => {
    draftRef.current = next;
    setDraft(next);
  }, []);

  useEffect(() => {
    const area = areaRef.current;
    if (!area) return;
    const update = () => {
      setViewport({
        width: Math.max(0, area.clientWidth),
        height: Math.max(0, area.clientHeight),
      });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(area);
    return () => observer.disconnect();
  }, [image]);

  useEffect(() => {
    const canvas = baseRef.current;
    if (!canvas || viewport.width === 0 || viewport.height === 0) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(
      image,
      region.x,
      region.y,
      region.width,
      region.height,
      0,
      0,
      canvas.width,
      canvas.height,
    );
  }, [image, region, viewport, pixelWidth, pixelHeight]);

  useEffect(() => {
    const canvas = layerRef.current;
    if (!canvas || viewport.width === 0 || viewport.height === 0) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const scaleX = canvas.width / Math.max(1, region.width);
    const scaleY = canvas.height / Math.max(1, region.height);
    ctx.setTransform(scaleX, 0, 0, scaleY, -region.x * scaleX, -region.y * scaleY);
    drawShapes(ctx, shapes);
    if (draft) drawShapes(ctx, [draft]);
  }, [shapes, draft, image, region, viewport, pixelWidth, pixelHeight]);

  useEffect(() => {
    updateDraft(null);
    drawingRef.current = false;
    cancelTextRef.current = true;
    setPendingText(null);
    setTextValue("");
  }, [image, region, updateDraft]);

  useEffect(() => {
    if (tool !== "text" && pendingText) {
      cancelTextRef.current = true;
      setPendingText(null);
      setTextValue("");
    }
  }, [tool, pendingText]);

  useEffect(() => {
    if (pendingText) textInputRef.current?.focus();
  }, [pendingText]);

  const toImagePoint = (clientX: number, clientY: number): CapturePoint => {
    const canvas = layerRef.current;
    if (!canvas) return { x: region.x, y: region.y };
    const rect = canvas.getBoundingClientRect();
    const scaleX = region.width / Math.max(1, rect.width);
    const scaleY = region.height / Math.max(1, rect.height);
    return {
      x: Math.max(
        region.x,
        Math.min(region.x + region.width, region.x + (clientX - rect.left) * scaleX),
      ),
      y: Math.max(
        region.y,
        Math.min(region.y + region.height, region.y + (clientY - rect.top) * scaleY),
      ),
    };
  };

  const displayScale = (): number => {
    const rect = layerRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return 1;
    return region.width / rect.width;
  };

  const commitText = useCallback(() => {
    if (cancelTextRef.current) {
      cancelTextRef.current = false;
      return;
    }
    const point = pendingText;
    const value = textValue.trim();
    setPendingText(null);
    setTextValue("");
    if (!point || value === "") return;
    const scale = displayScale();
    onCommit({
      kind: "text",
      color,
      opacity,
      x: point.x,
      y: point.y,
      text: value,
      size: textSizeFor(thickness, scale),
    });
  }, [color, onCommit, opacity, pendingText, textValue, thickness]);

  const handlePointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (disabled) return;
    if (pendingText) {
      commitText();
      return;
    }
    if (tool === "text") {
      event.preventDefault();
      cancelTextRef.current = false;
      setPendingText(toImagePoint(event.clientX, event.clientY));
      setTextValue("");
      return;
    }
    const point = toImagePoint(event.clientX, event.clientY);
    const scale = displayScale();
    const width = strokeWidthFor(thickness, scale);
    if (tool === "pen" || tool === "highlighter" || tool === "eraser") {
      const alpha = tool === "highlighter" ? opacity * 0.45 : tool === "eraser" ? 1 : opacity;
      updateDraft({
        kind: "stroke",
        tool,
        color: tool === "eraser" ? "#000000" : color,
        width,
        opacity: alpha,
        points: [point],
      });
    } else {
      updateDraft({
        kind: tool,
        color,
        width,
        opacity,
        from: point,
        to: point,
      });
    }
    drawingRef.current = true;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is unavailable in some environments.
    }
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current) return;
    const current = draftRef.current;
    if (!current) return;
    const point = toImagePoint(event.clientX, event.clientY);
    if (current.kind === "stroke") {
      const last = current.points[current.points.length - 1];
      if (last) {
        const minDistance = Math.max(0.5, current.width * 0.2);
        if (Math.hypot(point.x - last.x, point.y - last.y) < minDistance) return;
      }
      updateDraft({ ...current, points: [...current.points, point] });
    } else if (current.kind !== "text") {
      updateDraft({ ...current, to: point });
    }
  };

  const finishDrawing = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current) return;
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // Ignore if capture was not set.
    }
    drawingRef.current = false;
    const current = draftRef.current;
    updateDraft(null);
    if (!current) return;
    if (current.kind === "stroke") {
      if (current.points.length > 0) onCommit(current);
      return;
    }
    if (current.kind === "text") return;
    const dx = current.to.x - current.from.x;
    const dy = current.to.y - current.from.y;
    if (Math.hypot(dx, dy) < 1) return;
    if ((current.kind === "rect" || current.kind === "ellipse") && Math.abs(dx) < 2 && Math.abs(dy) < 2) {
      return;
    }
    onCommit(current);
  };

  const textLeft = pendingText
    ? ((pendingText.x - region.x) / Math.max(1, region.width)) * viewport.width
    : 0;
  const textTop = pendingText
    ? ((pendingText.y - region.y) / Math.max(1, region.height)) * viewport.height
    : 0;
  const cursorClass = tool === "text" ? "is-text" : "is-draw";

  return (
    <div ref={areaRef} className="capture-canvas-area">
      {viewport.width > 0 && viewport.height > 0 ? (
        <div
          className="capture-stage"
          style={{ width: `${viewport.width}px`, height: `${viewport.height}px` }}
        >
          <canvas
            ref={baseRef}
            className="capture-canvas capture-canvas-base"
            width={pixelWidth}
            height={pixelHeight}
            style={{ width: `${viewport.width}px`, height: `${viewport.height}px` }}
          />
          <canvas
            ref={layerRef}
            className={`capture-canvas capture-canvas-layer ${cursorClass}`}
            width={pixelWidth}
            height={pixelHeight}
            style={{ width: `${viewport.width}px`, height: `${viewport.height}px` }}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={finishDrawing}
            onPointerCancel={finishDrawing}
          />
          {pendingText ? (
            <textarea
              ref={textInputRef}
              className="capture-text-input"
              style={{
                left: `${textLeft}px`,
                top: `${textTop}px`,
                maxWidth: `${Math.max(120, viewport.width - textLeft)}px`,
                color,
                fontSize: `${16 + thickness * 2}px`,
              }}
              rows={1}
              value={textValue}
              aria-label={t("capture.textPlaceholder")}
              placeholder={t("capture.textPlaceholder")}
              spellCheck={false}
              onChange={(event) => setTextValue(event.target.value)}
              onBlur={() => commitText()}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  cancelTextRef.current = true;
                  setPendingText(null);
                  setTextValue("");
                  return;
                }
                if (
                  event.key === "Enter" &&
                  !event.shiftKey &&
                  !event.ctrlKey &&
                  !event.metaKey
                ) {
                  event.preventDefault();
                  commitText();
                }
              }}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
