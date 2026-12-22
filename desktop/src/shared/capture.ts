export const MAX_CAPTURE_EDGE = 2560;

export function exportDimensions(
  width: number,
  height: number,
  maxEdge = MAX_CAPTURE_EDGE,
): { width: number; height: number } {
  const safeWidth = Math.max(1, Math.round(width));
  const safeHeight = Math.max(1, Math.round(height));
  const longest = Math.max(safeWidth, safeHeight);
  if (longest <= maxEdge) return { width: safeWidth, height: safeHeight };
  const scale = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(safeWidth * scale)),
    height: Math.max(1, Math.round(safeHeight * scale)),
  };
}


export interface CaptureRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Normalizes a drag from one image point to another into a clamped region. */
export function regionFromPoints(
  from: { x: number; y: number },
  to: { x: number; y: number },
  imageWidth: number,
  imageHeight: number,
): CaptureRegion {
  const clampX = (value: number) => Math.max(0, Math.min(imageWidth, value));
  const clampY = (value: number) => Math.max(0, Math.min(imageHeight, value));
  const x1 = clampX(from.x);
  const y1 = clampY(from.y);
  const x2 = clampX(to.x);
  const y2 = clampY(to.y);
  return {
    x: Math.min(x1, x2),
    y: Math.min(y1, y2),
    width: Math.abs(x2 - x1),
    height: Math.abs(y2 - y1),
  };
}

/** Maps an image-pixel region to the CSS viewport where the screenshot is displayed. */
export function regionToCss(
  region: CaptureRegion,
  imageWidth: number,
  imageHeight: number,
  viewportWidth: number,
  viewportHeight: number,
): { left: number; top: number; width: number; height: number } {
  const scaleX = viewportWidth / Math.max(1, imageWidth);
  const scaleY = viewportHeight / Math.max(1, imageHeight);
  return {
    left: region.x * scaleX,
    top: region.y * scaleY,
    width: region.width * scaleX,
    height: region.height * scaleY,
  };
}

export function captureFileName(now = Date.now()): string {
  const date = new Date(now);
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(
    date.getHours(),
  )}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  return `capture-${stamp}.png`;
}
