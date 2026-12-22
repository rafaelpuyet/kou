export interface CaptureDisplaySize {
  size: { width: number; height: number };
  scaleFactor: number;
}

export interface CaptureWorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Physical pixel size of the screenshot thumbnail for a display. */
export function thumbnailSizeFor(display: CaptureDisplaySize): { width: number; height: number } {
  const scale =
    Number.isFinite(display.scaleFactor) && display.scaleFactor > 0 ? display.scaleFactor : 1;
  return {
    width: Math.max(1, Math.round(display.size.width * scale)),
    height: Math.max(1, Math.round(display.size.height * scale)),
  };
}

/** Picks the source matching the display id, falling back to the first screen. */
export function pickDisplaySource<T extends { display_id?: string }>(
  sources: T[],
  displayId: number,
): T | undefined {
  const wanted = String(displayId);
  return sources.find((source) => source.display_id === wanted) ?? sources[0];
}

export interface CaptureWindowDisplay extends CaptureDisplaySize {
  bounds: CaptureWorkArea;
}

/** Full-display overlay bounds for the captured monitor, or a centered fit for a mismatched
 *  shot (for example an E2E fixture whose pixels do not match the monitor). */
export function captureWindowBounds(
  shot: { width: number; height: number },
  display: CaptureWindowDisplay,
): CaptureWorkArea {
  const scale =
    Number.isFinite(display.scaleFactor) && display.scaleFactor > 0 ? display.scaleFactor : 1;
  const physicalWidth = Math.round(display.size.width * scale);
  const physicalHeight = Math.round(display.size.height * scale);
  if (Math.abs(shot.width - physicalWidth) <= 2 && Math.abs(shot.height - physicalHeight) <= 2) {
    return { ...display.bounds };
  }
  const fit = Math.min(
    display.bounds.width / Math.max(1, shot.width),
    display.bounds.height / Math.max(1, shot.height),
  );
  const width = Math.max(1, Math.round(shot.width * fit));
  const height = Math.max(1, Math.round(shot.height * fit));
  return {
    x: display.bounds.x + Math.round((display.bounds.width - width) / 2),
    y: display.bounds.y + Math.round((display.bounds.height - height) / 2),
    width,
    height,
  };
}
