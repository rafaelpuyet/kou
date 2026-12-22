import { desktopCapturer, screen } from "electron";
import type { CaptureShot } from "../shared/types";
import { pickDisplaySource, thumbnailSizeFor } from "./capture-source";

/** Captures the full display where the mouse cursor currently is. */
export async function captureCursorDisplay(): Promise<CaptureShot> {
  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor);
  const size = thumbnailSizeFor(display);
  const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: size });
  const source = pickDisplaySource(sources, display.id);
  if (!source || source.thumbnail.isEmpty()) {
    throw new Error("Screen capture is unavailable");
  }
  const image = source.thumbnail;
  const { width, height } = image.getSize();
  return {
    bytes: new Uint8Array(image.toPNG()),
    width,
    height,
    mime: "image/png",
  };
}
