import { translateNow } from "../i18n";
import { MAX_CAPTURE_EDGE, exportDimensions, type CaptureRegion } from "../../../shared/capture";
import type { CaptureShot } from "../../../shared/types";
import { drawShapes, type CaptureShape } from "./shapes";

export interface ExportedCapture {
  bytes: Uint8Array;
  width: number;
  height: number;
  mime: string;
}

function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error(translateNow("error.captureExport")));
        return;
      }
      void blob
        .arrayBuffer()
        .then((buffer) => resolve(new Uint8Array(buffer)), reject);
    }, "image/png");
  });
}

export async function exportCapture(
  image: HTMLImageElement,
  shapes: CaptureShape[],
  original: CaptureShot | null,
  region?: CaptureRegion,
): Promise<ExportedCapture> {
  const naturalWidth = image.naturalWidth;
  const naturalHeight = image.naturalHeight;
  const crop: CaptureRegion = region ?? {
    x: 0,
    y: 0,
    width: naturalWidth,
    height: naturalHeight,
  };
  const full =
    crop.x === 0 &&
    crop.y === 0 &&
    crop.width === naturalWidth &&
    crop.height === naturalHeight;
  const longest = Math.max(naturalWidth, naturalHeight);
  if (shapes.length === 0 && full && original && longest <= MAX_CAPTURE_EDGE) {
    return {
      bytes: original.bytes,
      width: original.width,
      height: original.height,
      mime: original.mime || "image/png",
    };
  }
  const size = exportDimensions(crop.width, crop.height);
  const base = document.createElement("canvas");
  base.width = size.width;
  base.height = size.height;
  const baseCtx = base.getContext("2d");
  if (!baseCtx) throw new Error(translateNow("error.canvasUnavailable"));
  baseCtx.imageSmoothingEnabled = true;
  baseCtx.imageSmoothingQuality = "high";
  baseCtx.drawImage(image, crop.x, crop.y, crop.width, crop.height, 0, 0, size.width, size.height);

  if (shapes.length > 0) {
    const layer = document.createElement("canvas");
    layer.width = size.width;
    layer.height = size.height;
    const layerCtx = layer.getContext("2d");
    if (!layerCtx) throw new Error(translateNow("error.canvasUnavailable"));
    const scaleX = size.width / crop.width;
    const scaleY = size.height / crop.height;
    layerCtx.setTransform(scaleX, 0, 0, scaleY, -crop.x * scaleX, -crop.y * scaleY);
    drawShapes(layerCtx, shapes);
    baseCtx.setTransform(1, 0, 0, 1, 0, 0);
    baseCtx.drawImage(layer, 0, 0);
  }
  const bytes = await canvasToPngBytes(base);
  return { bytes, width: size.width, height: size.height, mime: "image/png" };
}
