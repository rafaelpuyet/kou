import perseus from "../renderer/src/components/perseus.json";
import { mainMessages, type MainLanguage } from "./i18n";

export const OVERLAY_WIDTH = 280;
export const OVERLAY_HEIGHT = 44;
export const OVERLAY_TOP_MARGIN = 12;

export function overlayBounds(
  workArea: { x: number; y: number; width: number; height: number },
  width = OVERLAY_WIDTH,
  height = OVERLAY_HEIGHT,
): { x: number; y: number; width: number; height: number } {
  return {
    x: workArea.x + Math.floor((workArea.width - width) / 2),
    y: workArea.y + OVERLAY_TOP_MARGIN,
    width,
    height,
  };
}

export function overlayDocument(language: MainLanguage): string {
  const text = mainMessages(language).overlayControlling;
  return `<!doctype html>
<html lang="${language}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
  html, body { margin: 0; width: 100%; height: 100%; background: transparent; overflow: hidden; }
  body { display: flex; align-items: center; justify-content: center; font: 600 13px/1 system-ui, "Segoe UI", sans-serif; color: #f7f4ef; }
  .pill {
    display: flex; align-items: center; gap: 10px; height: 36px; padding: 0 14px 0 10px;
    border-radius: 15px; background: linear-gradient(115deg, #433128, #25221ff7 40%);
    border: 1px solid #ffdcc54d; box-shadow: 0 2px 4px #150b0438;
  }
  svg { color: #f1a575; flex: none; }
  .dot { width: 6px; height: 6px; border-radius: 50%; background: #ffb27e; box-shadow: 0 0 0 3px #ffb27e22; }
  @media (prefers-reduced-motion: no-preference) {
    .dot { animation: pulse 1.8s ease-out infinite; }
    @keyframes pulse { to { box-shadow: 0 0 0 7px #ffb27e00; } }
  }
</style>
</head>
<body>
  <div class="pill" role="status">
    <svg width="22" height="22" viewBox="0 0 64 64" fill="currentColor" aria-hidden="true">
      <path d="${perseus.helmet} ${perseus.face} ${perseus.wing}"/>
    </svg>
    <span>${text}</span><span class="dot" aria-hidden="true"></span>
  </div>
</body>
</html>`;
}

export function overlayDataUrl(language: MainLanguage): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(overlayDocument(language))}`;
}
