export type CaptureTool =
  | "pen"
  | "highlighter"
  | "line"
  | "arrow"
  | "rect"
  | "ellipse"
  | "text"
  | "eraser";

export interface CapturePoint {
  x: number;
  y: number;
}

export interface StrokeShape {
  kind: "stroke";
  tool: "pen" | "highlighter" | "eraser";
  color: string;
  width: number;
  opacity: number;
  points: CapturePoint[];
}

export interface BoxShape {
  kind: "line" | "arrow" | "rect" | "ellipse";
  color: string;
  width: number;
  opacity: number;
  from: CapturePoint;
  to: CapturePoint;
}

export interface TextShape {
  kind: "text";
  color: string;
  opacity: number;
  x: number;
  y: number;
  text: string;
  size: number;
}

export type CaptureShape = StrokeShape | BoxShape | TextShape;

export interface HistoryState {
  entries: CaptureShape[][];
  index: number;
}

const HISTORY_LIMIT = 120;

export function emptyHistory(): HistoryState {
  return { entries: [[]], index: 0 };
}

export function historyShapes(state: HistoryState): CaptureShape[] {
  return state.entries[state.index] ?? [];
}

export function pushHistory(state: HistoryState, shapes: CaptureShape[]): HistoryState {
  const entries = state.entries.slice(0, state.index + 1);
  entries.push(shapes);
  if (entries.length > HISTORY_LIMIT) entries.shift();
  return { entries, index: entries.length - 1 };
}

export function undoHistory(state: HistoryState): HistoryState {
  if (state.index <= 0) return state;
  return { ...state, index: state.index - 1 };
}

export function redoHistory(state: HistoryState): HistoryState {
  if (state.index >= state.entries.length - 1) return state;
  return { ...state, index: state.index + 1 };
}

export function strokeWidthFor(thickness: number, scale: number): number {
  return Math.max(1, thickness * Math.max(0.01, scale));
}

export function textSizeFor(thickness: number, scale: number): number {
  return Math.max(8, Math.round((16 + thickness * 2) * Math.max(0.01, scale)));
}

export function drawShape(ctx: CanvasRenderingContext2D, shape: CaptureShape): void {
  ctx.save();
  if (shape.kind === "stroke") {
    ctx.globalAlpha = shape.tool === "eraser" ? 1 : shape.opacity;
    ctx.globalCompositeOperation = shape.tool === "eraser" ? "destination-out" : "source-over";
    ctx.strokeStyle = shape.tool === "eraser" ? "#000000" : shape.color;
    ctx.fillStyle = ctx.strokeStyle;
    ctx.lineWidth = Math.max(1, shape.width);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    drawStroke(ctx, shape.points);
    ctx.restore();
    return;
  }
  ctx.globalAlpha = shape.opacity;
  ctx.strokeStyle = shape.color;
  ctx.fillStyle = shape.color;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  if (shape.kind === "text") {
    ctx.font = `600 ${Math.max(8, shape.size)}px Inter, "Segoe UI", sans-serif`;
    ctx.textBaseline = "top";
    const lineHeight = shape.size * 1.25;
    const lines = shape.text.split(/\r?\n/);
    lines.forEach((line, index) => {
      ctx.fillText(line, shape.x, shape.y + index * lineHeight);
    });
    ctx.restore();
    return;
  }
  ctx.lineWidth = Math.max(1, shape.width);
  const { from, to } = shape;
  if (shape.kind === "line") {
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x, to.y);
    ctx.stroke();
  } else if (shape.kind === "arrow") {
    drawArrow(ctx, shape);
  } else if (shape.kind === "rect") {
    ctx.beginPath();
    ctx.rect(from.x, from.y, to.x - from.x, to.y - from.y);
    ctx.stroke();
  } else {
    const cx = (from.x + to.x) / 2;
    const cy = (from.y + to.y) / 2;
    const rx = Math.abs(to.x - from.x) / 2;
    const ry = Math.abs(to.y - from.y) / 2;
    ctx.beginPath();
    ctx.ellipse(cx, cy, Math.max(0.01, rx), Math.max(0.01, ry), 0, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.restore();
}

function drawStroke(ctx: CanvasRenderingContext2D, points: CapturePoint[]): void {
  const first = points[0];
  if (!first) return;
  if (points.length === 1) {
    ctx.beginPath();
    ctx.arc(first.x, first.y, Math.max(0.5, ctx.lineWidth / 2), 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  ctx.beginPath();
  ctx.moveTo(first.x, first.y);
  if (points.length === 2) {
    const second = points[1];
    if (second) ctx.lineTo(second.x, second.y);
    ctx.stroke();
    return;
  }
  for (let index = 1; index < points.length - 1; index += 1) {
    const current = points[index];
    const next = points[index + 1];
    if (!current || !next) continue;
    const midX = (current.x + next.x) / 2;
    const midY = (current.y + next.y) / 2;
    ctx.quadraticCurveTo(current.x, current.y, midX, midY);
  }
  const last = points[points.length - 1];
  if (last) ctx.lineTo(last.x, last.y);
  ctx.stroke();
}

function drawArrow(ctx: CanvasRenderingContext2D, shape: BoxShape): void {
  const { from, to } = shape;
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.hypot(dx, dy);
  if (length < 0.01) return;
  const angle = Math.atan2(dy, dx);
  const head = Math.max(shape.width * 3.4, 12);
  const clampHead = Math.min(head, length);
  const shaftEnd = {
    x: to.x - Math.cos(angle) * clampHead * 0.78,
    y: to.y - Math.sin(angle) * clampHead * 0.78,
  };
  ctx.beginPath();
  ctx.moveTo(from.x, from.y);
  ctx.lineTo(shaftEnd.x, shaftEnd.y);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(to.x, to.y);
  ctx.lineTo(
    to.x - Math.cos(angle - Math.PI / 7) * clampHead,
    to.y - Math.sin(angle - Math.PI / 7) * clampHead,
  );
  ctx.lineTo(
    to.x - Math.cos(angle + Math.PI / 7) * clampHead,
    to.y - Math.sin(angle + Math.PI / 7) * clampHead,
  );
  ctx.closePath();
  ctx.fill();
}

export function drawShapes(ctx: CanvasRenderingContext2D, shapes: CaptureShape[]): void {
  for (const shape of shapes) drawShape(ctx, shape);
}
